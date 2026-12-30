// Ejecución de una tool con todo lo que la rodea: hooks, permisos, preguntas al
// usuario y eventos. Lo usan los dos tipos de agente: el loop propio (agent.ts) y el
// agente delegado de Claude, así ambos se comparten igual
import type { HookRunner } from '../hooks/runner.ts'
import type { AgentEvent, AgentEventBody } from './events.ts'
import type { Mutex } from './mutex.ts'
import type { PermissionAnswer, Permissions } from './permissions.ts'
import type { QuestionAnswer } from './questions.ts'
import type { ToolContext, ToolRegistry, ToolResult } from './tools.ts'
import { newId, type ContentBlock } from './types.ts'

export type Emit = (event: AgentEventBody) => void
export type ToolUse = Extract<ContentBlock, { type: 'tool_use' }>
export type ToolResultBlock = Extract<ContentBlock, { type: 'tool_result' }>

export type ToolRunnerOptions = {
  tools: ToolRegistry
  cwd: string
  agentId: string
  dialogs: Mutex // un solo diálogo con el usuario a la vez
  permissions?: Permissions // sin permisos (tests), todo se permite
  hooks?: HookRunner
  protectedRoot?: string // paso 24
}

// Cómo emite eventos el agente que usa el runner
export type ToolOutput = {
  emit: Emit
  forward: (event: AgentEvent) => void // reenvía tal cual (eventos de subagentes)
}

export class ToolRunner {
  constructor(private opts: ToolRunnerOptions) {}

  // Cambia la carpeta de trabajo (worktrees). Vale desde la siguiente tool
  moveTo(cwd: string, protectedRoot?: string, hooks?: HookRunner): void {
    Object.assign(this.opts, { cwd, protectedRoot, hooks })
  }

  get tools(): ToolRegistry {
    return this.opts.tools
  }

  async run(
    use: ToolUse,
    signal: AbortSignal,
    out: ToolOutput,
  ): Promise<ToolResultBlock> {
    if (signal.aborted) return cancelled(use)
    const { emit } = out
    emit({
      type: 'tool_start',
      toolUseId: use.id,
      name: use.name,
      input: use.input,
    })
    const started = performance.now()
    const result = await this.execute(use, signal, out)
    emit({
      type: 'tool_end',
      toolUseId: use.id,
      name: use.name,
      result: result.content,
      isError: result.isError,
      durationMs: Math.round(performance.now() - started),
    })
    return {
      type: 'tool_result',
      toolUseId: use.id,
      content: result.content,
      isError: result.isError,
    }
  }

  private async execute(
    use: ToolUse,
    signal: AbortSignal,
    out: ToolOutput,
  ): Promise<ToolResult> {
    const hooks = this.opts.hooks
    const warn = (warnings?: string[]) =>
      warnings?.forEach((text) =>
        out.emit({ type: 'notice', level: 'error', text }),
      )

    // PreToolUse: los hooks pueden bloquear la tool o cambiar su input
    let input = use.input
    if (hooks?.has('PreToolUse')) {
      const pre = await hooks.run(
        { event: 'PreToolUse', toolName: use.name, input },
        use.name,
      )
      warn(pre.warnings)
      if (pre.decision === 'block') {
        return {
          content: `Bloqueado por un hook: ${pre.reason ?? ''}`,
          isError: true,
        }
      }
      if (pre.updatedInput !== undefined) input = pre.updatedInput
    }

    // Después del hook: se comprueba el input que de verdad se va a ejecutar
    const denied = await this.checkPermission(use.name, input, signal, out.emit)
    if (denied) return { content: denied, isError: true }

    const result = await this.opts.tools.run(
      use.name,
      input,
      this.context(signal, out),
    )

    // PostToolUse: los hooks pueden añadir información para el modelo
    if (hooks?.has('PostToolUse')) {
      const post = await hooks.run(
        {
          event: 'PostToolUse',
          toolName: use.name,
          input,
          result: result.content,
          isError: result.isError,
        },
        use.name,
      )
      warn(post.warnings)
      if (post.additionalContext) {
        result.content += `\n\n<hook>\n${post.additionalContext}\n</hook>`
      }
      if (post.decision === 'block')
        result.content += `\n\n<hook>\n${post.reason ?? ''}\n</hook>`
    }
    return result
  }

  // Devuelve null si se puede ejecutar, o el mensaje para el modelo si no
  private async checkPermission(
    name: string,
    input: unknown,
    signal: AbortSignal,
    emit: Emit,
  ): Promise<string | null> {
    const permissions = this.opts.permissions
    const tool = this.opts.tools.get(name)
    // Sin permisos configurados (tests) o tool inexistente: el registry se encarga
    if (!permissions || !tool) return null
    // Con un input inválido no hay nada que ejecutar: el registry dará el error
    const parsed = tool.schema.safeParse(input)
    if (!parsed.success) return null

    const target = tool.permissionTarget?.(parsed.data)
    // Se evalúa dentro del mutex: si mientras esperábamos el usuario respondió
    // "permitir siempre" a una petición igual, ya no hace falta preguntar
    return this.opts.dialogs.run(async () => {
      const decision = permissions.evaluate(tool, target)
      if (decision === 'allow') return null
      if (decision === 'deny' || !permissions.interactive) {
        return permissions.denialMessage(tool, false)
      }
      const answer = await askUser<PermissionAnswer>(
        signal,
        'deny',
        (respond) =>
          emit({
            type: 'permission_request',
            request: {
              requestId: newId(),
              toolName: name,
              input,
              target,
              respond,
            },
          }),
      )
      if (answer === 'deny') return permissions.denialMessage(tool, true)
      if (answer === 'allow_always')
        await permissions.allowAlways(tool.name, target)
      return null
    })
  }

  private context(signal: AbortSignal, out: ToolOutput): ToolContext {
    const interactive = this.opts.permissions?.interactive ?? true
    return {
      cwd: this.opts.cwd,
      protectedRoot: this.opts.protectedRoot,
      signal,
      agentId: this.opts.agentId,
      emit: out.emit,
      forward: out.forward,
      // Los cambios de archivos viajan como eventos: así llegan a la sesión en orden
      recordFileChange: (change) => out.emit({ type: 'file_changed', change }),
      ask: interactive
        ? {
            question: (questions) =>
              this.opts.dialogs.run(() =>
                askUser<QuestionAnswer[] | null>(signal, null, (respond) =>
                  out.emit({
                    type: 'question_request',
                    request: { requestId: newId(), questions, respond },
                  }),
                ),
              ),
          }
        : undefined,
    }
  }
}

// Emite una petición a la UI y espera a que llame a respond().
// Si el usuario cancela el turno mientras tanto, se responde `onAbort`.
async function askUser<T>(
  signal: AbortSignal,
  onAbort: T,
  send: (respond: (answer: T) => void) => void,
): Promise<T> {
  if (signal.aborted) return onAbort
  const { promise, resolve } = Promise.withResolvers<T>()
  const abort = () => resolve(onAbort)
  signal.addEventListener('abort', abort, { once: true })
  send(resolve)
  try {
    return await promise
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

export function cancelled(use: ToolUse): ToolResultBlock {
  return {
    type: 'tool_result',
    toolUseId: use.id,
    content: 'Cancelado por el usuario',
    isError: true,
  }
}
