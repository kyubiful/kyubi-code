// El agent loop: llama al modelo, ejecuta las tools que pide y repite.
import type { HookRunner } from '../hooks/runner.ts'
import { Channel } from './channel.ts'
import type { AgentEvent } from './events.ts'
import { Mutex } from './mutex.ts'
import type { Permissions } from './permissions.ts'
import { ProviderError, type Provider, type StopReason } from './provider.ts'
import {
  cancelled,
  ToolRunner,
  type Emit,
  type ToolOutput,
  type ToolResultBlock,
  type ToolUse,
} from './tool-runner.ts'
import { errorMessage, type ToolRegistry } from './tools.ts'
import {
  newId,
  userMessage,
  type ContentBlock,
  type Message,
  type Usage,
} from './types.ts'

export type AgentOptions = {
  provider: Provider
  model: string
  tools: ToolRegistry
  system: string
  cwd: string
  maxTurns?: number
  agentId?: string
  parentAgentId?: string
  messages?: Message[] // historial previo (resume, paso 17)
  retryBaseMs?: number // espera antes del primer reintento (los tests usan 0)
  sessionId?: string // se pasa al provider para la caché de prompts
  permissions?: Permissions // sin permisos (tests), todo se permite
  // Texto que se añade al final de cada petición sin guardarlo en el historial
  // (p.ej. el recordatorio de tareas abiertas)
  reminder?: () => string | undefined
  hooks?: HookRunner // paso 20
  protectedRoot?: string // repo principal: no se escribe en él desde un worktree
  dialogs?: Mutex // los subagentes comparten el del agente principal (paso 23)
  // Antes de cada llamada al modelo: si devuelve algo, el historial se sustituye por
  // la versión compactada (paso 19). Lo decide el harness, que conoce la config.
  maybeCompact?: (
    messages: Message[],
    lastUsage: Usage | undefined,
    signal: AbortSignal,
  ) => Promise<Compacted | undefined>
}

export type Compacted = {
  messages: Message[]
  summary: string
  summaryId: string
  firstKeptId: string | null
}

// Lo que la UI y los subagentes necesitan de un agente. En el paso 25 lo
// implementa también el agente delegado de Claude.
export interface AgentRunner {
  moveTo?(cwd: string, protectedRoot?: string, hooks?: HookRunner): void // solo los que usan nuestras tools
  run(input: string, signal: AbortSignal): AsyncIterable<AgentEvent>
  enqueue(text: string): void
  takeQueued(): string[] // lo que aún no se ha entregado (al cambiar de agente)
  readonly messages: Message[]
}

const MAX_RETRIES = 3

export class Agent implements AgentRunner {
  readonly id: string
  messages: Message[]
  // Mensajes que el usuario escribe mientras el agente trabaja
  private queued: string[] = []
  // Hooks, permisos y ejecución de cada tool
  private toolRunner: ToolRunner
  // Uso del último turno: decide si hay que compactar
  private lastUsage: Usage | undefined

  constructor(private opts: AgentOptions) {
    this.id = opts.agentId ?? 'main'
    this.messages = opts.messages ?? []
    this.toolRunner = new ToolRunner({
      tools: opts.tools,
      cwd: opts.cwd,
      agentId: this.id,
      // Un solo diálogo con el usuario a la vez (compartido con los subagentes)
      dialogs: opts.dialogs ?? new Mutex(),
      permissions: opts.permissions,
      hooks: opts.hooks,
      protectedRoot: opts.protectedRoot,
    })
  }

  run(input: string, signal: AbortSignal): AsyncIterable<AgentEvent> {
    const channel = new Channel<AgentEvent>()
    const emit: Emit = (event) =>
      channel.push({
        ...event,
        agentId: this.id,
        parentAgentId: this.opts.parentAgentId,
      })
    // Los eventos de los subagentes ya traen su agentId: se reenvían tal cual
    const out: ToolOutput = { emit, forward: (event) => channel.push(event) }

    this.loop(input, signal, out)
      .catch((error) => {
        emit({ type: 'error', error: errorMessage(error), retryable: false })
        emit({ type: 'done', reason: 'error' })
      })
      .finally(() => channel.close())

    return channel
  }

  // Cambia la carpeta de trabajo en mitad de la conversación (worktrees).
  // Vale desde la siguiente tool
  moveTo(cwd: string, protectedRoot?: string, hooks?: HookRunner): void {
    this.toolRunner.moveTo(cwd, protectedRoot, hooks)
    Object.assign(this.opts, { cwd })
  }

  // Añade un mensaje del usuario que se entregará al modelo al final del turno actual
  enqueue(text: string): void {
    this.queued.push(text)
  }

  private async loop(input: string, signal: AbortSignal, out: ToolOutput) {
    const { emit } = out
    this.addMessage(userMessage(input), emit)
    const maxTurns = this.opts.maxTurns ?? 50

    for (let turn = 1; turn <= maxTurns; turn++) {
      await this.compactIfNeeded(signal, emit)
      emit({ type: 'turn_start', turn })
      const { blocks, stopReason } = await this.streamTurn(signal, emit)
      if (blocks.length) {
        this.addMessage(
          { id: newId(), role: 'assistant', content: blocks },
          emit,
        )
      }
      emit({ type: 'turn_end', turn, stopReason })

      const toolUses = blocks.filter((block) => block.type === 'tool_use')
      if (toolUses.length) {
        // Cada tool_use necesita SIEMPRE su tool_result, también si se cancela
        const results: ContentBlock[] = await this.runTools(
          toolUses,
          signal,
          out,
        )
        // Los mensajes en cola viajan junto a los resultados
        for (const text of this.takeQueued())
          results.push({ type: 'text', text })
        this.addMessage({ id: newId(), role: 'user', content: results }, emit)
      }
      if (signal.aborted) return emit({ type: 'done', reason: 'aborted' })
      if (!toolUses.length) {
        // Si el usuario escribió mientras el modelo respondía, se sigue con eso
        const queued = this.takeQueued()
        if (!queued.length) return emit({ type: 'done', reason: 'completed' })
        this.addMessage(userMessage(queued.join('\n\n')), emit)
      }
    }
    emit({ type: 'done', reason: 'max_turns' })
  }

  // Una llamada al modelo. Acumula los eventos en bloques y los reenvía a la UI.
  private async streamTurn(
    signal: AbortSignal,
    emit: Emit,
  ): Promise<{ blocks: ContentBlock[]; stopReason: StopReason }> {
    for (let attempt = 1; ; attempt++) {
      const blocks: ContentBlock[] = []
      let stopReason: StopReason = 'end_turn'
      let streamed = false
      try {
        const stream = this.opts.provider.stream(
          {
            model: this.opts.model,
            system: this.opts.system,
            messages: this.withReminder(),
            tools: this.opts.tools.specs(),
            sessionId: this.opts.sessionId,
          },
          signal,
        )
        for await (const event of stream) {
          streamed = true
          switch (event.type) {
            case 'text_delta': {
              const last = blocks.at(-1)
              if (last?.type === 'text') last.text += event.text
              else blocks.push({ type: 'text', text: event.text })
              emit(event)
              break
            }
            case 'thinking_delta': {
              const last = blocks.at(-1)
              // Con providerData el bloque ya está cerrado: empieza otro
              if (last?.type === 'thinking' && !last.providerData)
                last.text += event.text
              else blocks.push({ type: 'thinking', text: event.text })
              emit(event)
              break
            }
            case 'thinking_end': {
              const last = blocks.at(-1)
              if (last?.type === 'thinking' && !last.providerData)
                last.providerData = event.providerData
              else {
                blocks.push({
                  type: 'thinking',
                  text: '',
                  providerData: event.providerData,
                })
              }
              break
            }
            case 'tool_use':
              blocks.push({ ...event, type: 'tool_use' })
              break
            case 'usage':
              this.lastUsage = event.usage
              emit(event)
              break
            case 'done':
              stopReason = event.stopReason
              break
          }
        }
        return { blocks, stopReason }
      } catch (error) {
        // Cancelado por el usuario: nos quedamos con lo que haya llegado
        if (signal.aborted) return { blocks, stopReason: 'aborted' }
        // Reintentar solo si es un error temporal y aún no se ha emitido nada
        const retryable =
          error instanceof ProviderError && error.retryable && !streamed
        if (!retryable || attempt >= MAX_RETRIES) throw error
        emit({ type: 'error', error: errorMessage(error), retryable: true })
        await sleep(
          (this.opts.retryBaseMs ?? 1000) * 2 ** (attempt - 1),
          signal,
        )
      }
    }
  }

  // Las tools de solo lectura seguidas se ejecutan en paralelo; las que escriben,
  // una a una y en orden (dos edits al mismo archivo a la vez se pisarían).
  private async runTools(
    toolUses: ToolUse[],
    signal: AbortSignal,
    out: ToolOutput,
  ): Promise<ToolResultBlock[]> {
    const results: ToolResultBlock[] = []
    let batch: ToolUse[] = []
    const run = (use: ToolUse) => this.toolRunner.run(use, signal, out)
    const flush = async () => {
      results.push(...(await Promise.all(batch.map(run))))
      batch = []
    }
    for (const use of toolUses) {
      if (this.opts.tools.get(use.name)?.readOnly) {
        batch.push(use)
      } else {
        await flush()
        results.push(signal.aborted ? cancelled(use) : await run(use))
      }
    }
    await flush()
    return results
  }

  // Copia del historial con el recordatorio añadido al último mensaje del usuario
  private withReminder(): Message[] {
    const reminder = this.opts.reminder?.()
    const last = this.messages.at(-1)
    if (!reminder || last?.role !== 'user') return this.messages
    return [
      ...this.messages.slice(0, -1),
      { ...last, content: [...last.content, { type: 'text', text: reminder }] },
    ]
  }

  private async compactIfNeeded(signal: AbortSignal, emit: Emit) {
    const compacted = await this.opts.maybeCompact?.(
      this.messages,
      this.lastUsage,
      signal,
    )
    if (!compacted) return
    const tokensBefore =
      (this.lastUsage?.inputTokens ?? 0) + (this.lastUsage?.outputTokens ?? 0)
    this.messages = compacted.messages
    this.lastUsage = undefined
    emit({
      type: 'compaction',
      summary: compacted.summary,
      summaryId: compacted.summaryId,
      firstKeptId: compacted.firstKeptId,
      tokensBefore,
    })
  }

  takeQueued(): string[] {
    const queued = this.queued
    this.queued = []
    return queued
  }

  private addMessage(message: Message, emit: Emit) {
    this.messages.push(message)
    emit({ type: 'message_added', message })
  }
}

// sleep que termina antes si se cancela
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
  })
}
