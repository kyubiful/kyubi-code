[← Paso 24c](24c-agentes-principales.md) · [Índice](../ROADMAP.md) · [Paso 26 →](26-anthropic-api.md)

# Paso 25 — Claude con tu suscripción (Agent SDK)

*Fase G — Más providers*

**Objetivo**: usar Claude con tu suscripción Pro/Max de forma legítima.

Los términos de Anthropic no permiten usar el token OAuth de la suscripción desde harnesses de terceros llamando a la API directamente. El **Claude Agent SDK** sí: lanza Claude Code por debajo con tu login (`claude login`). La diferencia importante es que **el loop lo ejecuta el SDK, no tú**. Este paso enseña cómo integrar un agente "delegado" sin que el resto del harness lo note.

**1. Refactor: `core/tool-runner.ts`.** Toda la ejecución de una tool (hooks, permisos, preguntas, eventos) sale de `agent.ts` a un `ToolRunner`. Así nuestro loop y el agente delegado ejecutan las tools exactamente igual. Es un refactor típico: aparece en cuanto hay un segundo usuario de un código.

**2. `AgentRunner`** es la interfaz con la que trabaja el harness, con `enqueue` y `takeQueued`. `newRunner()` crea el agente adecuado para el provider **de cada agente**: un principal o un subagente con `model: claude/sonnet` usa el SDK aunque el resto no.

**3. `providers/claude-sdk.ts`:**

- `ClaudeSdkAgent` llama a `query()` del SDK con `tools: []` (sin las tools de Claude Code), `settingSources: []` (sin tu `CLAUDE.md` ni tus settings de Claude Code: manda la config de kyubi), **nuestras tools** expuestas con un servidor MCP en proceso (`createSdkMcpServer`, publicando su JSON Schema tal cual para que los argumentos lleguen enteros: convertirlo a zod los recorta y no admite todos los esquemas) y `canUseTool`, que solo deja pasar esas tools. Los hooks y permisos se comprueban al ejecutar cada una, con el `ToolRunner`: así el permiso se pide sobre el input que deja el hook `PreToolUse`. Comprobarlo en `canUseTool` (antes del hook) dejaría ejecutar un input que nadie ha revisado.
- `SdkMessageMapper` traduce los mensajes del SDK a nuestros eventos y mensajes, así las sesiones y la UI funcionan igual. El SDK manda cada mensaje del asistente en varios trozos con el mismo id, que se agrupan.
- El SDK lleva su propia sesión: su id se guarda como entrada `meta` (`provider_session`) para retomarla con `--continue`. Se anota **después** de los mensajes de cada respuesta, y `providerSession()` solo la devuelve si detrás no hay mensajes, rewinds ni compactions; `fork()` no la copia. Así, si el SDK no conoce la conversación (después de `/model`, un rewind o un fork), se le pasa como texto (`transcript`) en vez de retomar una sesión desfasada.
- **Las restricciones del paso 24c siguen valiendo**: el SDK solo recibe las tools que deja ver el agente (incluido el `agent` limitado), y el `ToolRunner` aplica su modo de permisos.
- `ClaudeSdkProvider` es un provider "de un solo turno" sin tools, para lo que no necesita loop: títulos y resúmenes de compaction.

## Instala

````bash
bun add @anthropic-ai/claude-agent-sdk
````

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `src/harness.ts` (cambios)

````diff
@@ -13,7 +13,7 @@ import { builtinCommands } from './commands/builtin.ts'
 import { loadCustomCommands } from './commands/custom.ts'
 import { CommandRegistry, parseCommand } from './commands/index.ts'
 import type { Command } from './commands/types.ts'
-import { Agent, type Compacted } from './core/agent.ts'
+import { Agent, type AgentRunner, type Compacted } from './core/agent.ts'
 import { Channel } from './core/channel.ts'
 import {
   configPaths,
@@ -40,6 +40,10 @@ import { messageText, newId, type Message, type Usage } from './core/types.ts'
 import { UsageTracker } from './core/usage.ts'
 import { HookRunner } from './hooks/runner.ts'
 import { McpManager } from './mcp/manager.ts'
+import {
+  ClaudeSdkAgent,
+  PROVIDER_ID as CLAUDE_ID,
+} from './providers/claude-sdk.ts'
 import { createProvider } from './providers/index.ts'
 import {
   loadSkills,
@@ -76,6 +80,22 @@ export type HarnessOptions = {
   agent?: string // --agent: agente principal pedido en la CLI
 }
 
+type RunnerOptions = {
+  provider: Provider // cada agente puede usar el suyo
+  model: string
+  tools: ToolRegistry
+  system: string
+  cwd: string
+  sessionId: string
+  messages?: Message[]
+  sdkSessionId?: string
+  agentId?: string
+  parentAgentId?: string
+  hooks?: HookRunner // los de un worktree
+  protectedRoot?: string
+  main: boolean // agente principal (los subagentes no tienen recordatorios ni compaction)
+}
+
 export type CreateOptions = {
   cwd: string
   overrides?: ConfigInput // flags de la CLI
@@ -107,7 +127,7 @@ export class Harness {
   // Cambian con /model, /clear y /resume
   provider: Provider
   model: ModelInfo
-  agent: Agent
+  agent: AgentRunner
   session: SessionStore
   private lastMessageId: string | null = null
   // Worktree en el que se ha entrado durante la conversación
@@ -177,7 +197,10 @@ export class Harness {
     const result = await this.hooks.run({ event: 'SessionStart', source })
     if (result.additionalContext) {
       this.system += `\n\n# Contexto de los hooks\n\n${result.additionalContext}`
-      this.agent = this.createAgent(this.agent.messages)
+      this.agent = this.createAgent(
+        this.agent.messages,
+        this.session.providerSession(CLAUDE_ID),
+      )
     }
   }
 
@@ -222,7 +245,10 @@ export class Harness {
     ])
     this.session = opts.session ?? SessionStore.create(this.cwd)
     this.tasks.tasks = this.session.tasks()
-    this.agent = this.createAgent(this.session.messages())
+    this.agent = this.createAgent(
+      this.session.messages(),
+      this.session.providerSession(CLAUDE_ID),
+    )
 
     for (const tool of worktreeTools(
       (name) => this.enterWorktree(name),
@@ -264,7 +290,10 @@ export class Harness {
         this.model = this.baseModel!.model
       }
       if (opts.flags?.mode) this.permissions.mode = this.baseMode!
-      this.agent = this.createAgent(this.agent.messages)
+      this.agent = this.createAgent(
+        this.agent.messages,
+        this.session.providerSession(CLAUDE_ID),
+      )
     }
   }
 
@@ -379,7 +408,7 @@ export class Harness {
     }
     this.worktree = await createWorktree(this.cwd, name)
     const { path, branch, main } = this.worktree
-    this.agent.moveTo(path, main, this.hooksFor(path))
+    this.agent.moveTo?.(path, main, this.hooksFor(path))
     return `Ahora trabajas en ${path} (rama ${branch}). Usa rutas relativas o de esta carpeta.`
   }
 
@@ -392,7 +421,7 @@ export class Harness {
       `kyubi: cambios de ${worktree.name}`,
     )
     this.worktree = undefined
-    this.agent.moveTo(this.cwd, undefined, this.hooks)
+    this.agent.moveTo?.(this.cwd, undefined, this.hooks)
     if (!changed) {
       return removeWorktree(worktree)
         ? `De vuelta en ${this.cwd}. El worktree no tenía cambios y se ha borrado.`
@@ -438,7 +467,7 @@ export class Harness {
     })
     session.append({ type: 'meta', key: 'title', value: input.description })
 
-    const agent = new Agent({
+    const agent = this.newRunner({
       provider: chosen.provider,
       model: chosen.model.id,
       tools,
@@ -447,12 +476,11 @@ export class Harness {
       agentId: `${definition.name}-${newId().slice(0, 6)}`,
       parentAgentId: ctx.agentId,
       sessionId: session.id,
-      permissions: this.permissions,
       // En un worktree, los hooks actúan sobre él y las tools no pueden
       // escribir en el repo principal
       hooks: this.hooksFor(cwd),
       protectedRoot: worktree?.main ?? ctx.protectedRoot,
-      dialogs: this.dialogs,
+      main: false,
     })
 
     let turns = 0
@@ -496,9 +524,10 @@ export class Harness {
     )
   }
 
-  private createAgent(messages: Message[]): Agent {
+  // `sdkSessionId`: al retomar una sesión de Claude (paso 25), la del lado del SDK
+  private createAgent(messages: Message[], sdkSessionId?: string): AgentRunner {
     const rules = this.profile?.tools && agentToolRules(this.profile.tools)
-    return new Agent({
+    return this.newRunner({
       provider: this.provider,
       model: this.model.id,
       tools: rules
@@ -515,14 +544,34 @@ export class Harness {
         : this.system,
       cwd: this.workdir,
       sessionId: this.session.id,
-      permissions: this.permissions,
       hooks: this.hooksFor(this.workdir),
       protectedRoot: this.worktree?.main,
-      dialogs: this.dialogs,
-      reminder: () => this.tasks.reminder(),
-      maybeCompact: (messages, lastUsage, signal) =>
-        this.maybeCompact(messages, lastUsage, signal),
       messages,
+      sdkSessionId,
+      main: true,
+    })
+  }
+
+  // Crea el agente adecuado para el provider: nuestro loop o el delegado de Claude
+  private newRunner(opts: RunnerOptions): AgentRunner {
+    const shared = {
+      permissions: this.permissions,
+      hooks: opts.hooks ?? this.hooks,
+      dialogs: this.dialogs,
+    }
+    if (opts.provider.id === CLAUDE_ID) {
+      // El SDK hace su propia compaction: no le pasamos maybeCompact
+      return new ClaudeSdkAgent({ ...opts, ...shared })
+    }
+    return new Agent({
+      ...opts,
+      ...shared,
+      // El recordatorio de tareas y la compaction automática, solo en el principal
+      reminder: opts.main ? () => this.tasks.reminder() : undefined,
+      maybeCompact: opts.main
+        ? (messages, lastUsage, signal) =>
+            this.maybeCompact(messages, lastUsage, signal)
+        : undefined,
     })
   }
 
@@ -564,7 +613,10 @@ export class Harness {
     this.session = session
     this.tasks.tasks = session.tasks()
     this.usage.reset()
-    this.agent = this.createAgent(session.messages())
+    this.agent = this.createAgent(
+      session.messages(),
+      session.providerSession(CLAUDE_ID),
+    )
   }
 
   // Copia la conversación a una sesión nueva y sigue en ella
@@ -702,6 +754,13 @@ export class Harness {
       case 'tasks_updated':
         this.session.append({ type: 'tasks', tasks: event.tasks })
         break
+      case 'provider_session':
+        this.session.append({
+          type: 'meta',
+          key: 'provider_session',
+          value: { provider: event.provider, id: event.id },
+        })
+        break
       case 'compaction':
         this.session.append({
           type: 'compaction',
````

### `src/core/agent.ts` (archivo completo)

````ts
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
              if (last?.type === 'thinking') last.text += event.text
              else blocks.push({ type: 'thinking', text: event.text })
              emit(event)
              break
            }
            case 'thinking_end': {
              const last = blocks.at(-1)
              if (last?.type === 'thinking')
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
````

### `src/core/events.ts` (cambios)

````diff
@@ -37,6 +37,7 @@ export type AgentEventBody =
       firstKeptId: string | null
       tokensBefore: number
     }
+  | { type: 'provider_session'; provider: string; id: string } // sesión del lado del provider (paso 25)
   | { type: 'file_changed'; change: FileChange } // write/edit: se guarda como checkpoint
   | { type: 'select_request'; request: SelectRequest } // un /comando pide elegir algo
   | { type: 'prefill'; text: string } // un /comando deja texto en la caja
````

### `src/core/tool-runner.ts` (nuevo)

````ts
// Ejecución de una tool con todo lo que la rodea: hooks, permisos, preguntas al
// usuario y eventos. Lo usan los dos tipos de agente: el loop propio (agent.ts) y el
// agente delegado de Claude (paso 25), así ambos se comportan igual.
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
````

### `src/providers/claude-sdk.ts` (nuevo)

````ts
// Claude con tu suscripción (Pro/Max) a través del Claude Agent SDK.
//
// Los términos de Anthropic no permiten usar el token OAuth de la suscripción desde
// harnesses de terceros llamando a la API directamente. El Agent SDK sí: lanza
// Claude Code por debajo con tu login (`claude login`). La diferencia importante es
// que el loop lo ejecuta el SDK, no nosotros. Por eso aquí hay dos piezas:
//
// - ClaudeSdkProvider: un Provider "de un solo turno" (sin tools) para lo que no
//   necesita loop: títulos de sesión y resúmenes de compaction.
// - ClaudeSdkAgent: un AgentRunner que delega el loop en el SDK. Le damos NUESTRAS
//   tools mediante un servidor MCP en proceso y desactivamos las suyas; los permisos,
//   hooks y eventos pasan por el mismo ToolRunner que usa nuestro loop.
import {
  createSdkMcpServer,
  query,
  type Options,
  type SDKMessage,
} from '@anthropic-ai/claude-agent-sdk'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import type { AgentRunner } from '../core/agent.ts'
import { Channel } from '../core/channel.ts'
import type { AgentEvent, AgentEventBody } from '../core/events.ts'
import type { HookRunner } from '../hooks/runner.ts'
import { Mutex } from '../core/mutex.ts'
import type { Permissions } from '../core/permissions.ts'
import type {
  ModelInfo,
  Provider,
  ProviderEvent,
  StopReason,
  StreamRequest,
} from '../core/provider.ts'
import { ToolRunner, type Emit, type ToolOutput } from '../core/tool-runner.ts'
import { errorMessage, type ToolRegistry } from '../core/tools.ts'
import {
  messageText,
  newId,
  userMessage,
  type ContentBlock,
  type Message,
  type Usage,
} from '../core/types.ts'

export const PROVIDER_ID = 'claude'
type DoneEvent = Extract<AgentEventBody, { type: 'done' }>
const SERVER_NAME = 'kyubi' // nuestras tools llegan al modelo como mcp__kyubi__<tool>
const PREFIX = `mcp__${SERVER_NAME}__`

// El SDK acepta alias que siempre apuntan al modelo más reciente de cada familia
const MODELS: ModelInfo[] = [
  {
    id: 'sonnet',
    name: 'Claude Sonnet',
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    supportsThinking: true,
  },
  {
    id: 'opus',
    name: 'Claude Opus',
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
    supportsThinking: true,
  },
  {
    id: 'haiku',
    name: 'Claude Haiku',
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
    supportsThinking: true,
  },
]

// Opciones comunes: sin tools ni configuración de Claude Code (CLAUDE.md, settings...):
// manda la configuración de kyubi
function baseOptions(model: string, system: string, cwd: string): Options {
  return {
    model,
    systemPrompt: system,
    cwd,
    tools: [], // desactiva las tools integradas (Read, Bash...)
    settingSources: [],
    includePartialMessages: true, // eventos de streaming (texto token a token)
    env: { ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: 'kyubi-code/0.1' },
  }
}

export class ClaudeSdkProvider implements Provider {
  readonly id = PROVIDER_ID

  models(): ModelInfo[] {
    return MODELS
  }

  // Un turno sin tools: el historial va como texto en el prompt
  async *stream(
    req: StreamRequest,
    signal: AbortSignal,
  ): AsyncIterable<ProviderEvent> {
    const abortController = new AbortController()
    signal.addEventListener('abort', () => abortController.abort(), {
      once: true,
    })
    const prompt = transcript(req.messages)
    const messages = query({
      prompt,
      options: {
        ...baseOptions(req.model, req.system, process.cwd()),
        maxTurns: 1,
        persistSession: false,
        abortController,
      },
    })
    for await (const message of messages) {
      if (message.type === 'stream_event') {
        const event = message.event
        if (
          event.type === 'content_block_delta' &&
          event.delta.type === 'text_delta'
        ) {
          yield { type: 'text_delta', text: event.delta.text }
        }
      } else if (message.type === 'result') {
        yield { type: 'usage', usage: toUsage(message.usage) }
        yield { type: 'done', stopReason: 'end_turn' }
      }
    }
  }
}

export type ClaudeSdkAgentOptions = {
  model: string
  system: string
  cwd: string
  tools: ToolRegistry
  permissions?: Permissions
  hooks?: HookRunner
  protectedRoot?: string // paso 24
  dialogs?: Mutex
  agentId?: string
  parentAgentId?: string
  messages?: Message[]
  sdkSessionId?: string // para continuar la conversación del lado del SDK
  maxTurns?: number
  query?: typeof query // los tests pasan uno simulado
}

export class ClaudeSdkAgent implements AgentRunner {
  readonly id: string
  messages: Message[]
  private sdkSessionId: string | undefined
  private queued: string[] = []
  private toolRunner: ToolRunner

  constructor(private opts: ClaudeSdkAgentOptions) {
    this.id = opts.agentId ?? 'main'
    this.messages = opts.messages ?? []
    this.sdkSessionId = opts.sdkSessionId
    this.toolRunner = new ToolRunner({
      tools: opts.tools,
      cwd: opts.cwd,
      agentId: this.id,
      dialogs: opts.dialogs ?? new Mutex(),
      permissions: opts.permissions,
      hooks: opts.hooks,
      protectedRoot: opts.protectedRoot,
    })
  }

  moveTo(cwd: string, protectedRoot?: string, hooks?: HookRunner): void {
    this.toolRunner.moveTo(cwd, protectedRoot, hooks)
  }

  enqueue(text: string): void {
    this.queued.push(text)
  }

  takeQueued(): string[] {
    return this.queued.splice(0)
  }

  run(input: string, signal: AbortSignal): AsyncIterable<AgentEvent> {
    const channel = new Channel<AgentEvent>()
    const emit: Emit = (event) =>
      channel.push({
        ...event,
        agentId: this.id,
        parentAgentId: this.opts.parentAgentId,
      })
    const out: ToolOutput = { emit, forward: (event) => channel.push(event) }

    this.loop(input, signal, out)
      .catch((error) => {
        if (signal.aborted) return emit({ type: 'done', reason: 'aborted' })
        emit({ type: 'error', error: errorMessage(error), retryable: false })
        emit({ type: 'done', reason: 'error' })
      })
      .finally(() => channel.close())
    return channel
  }

  private async loop(input: string, signal: AbortSignal, out: ToolOutput) {
    let prompt: string | undefined = input
    while (prompt !== undefined) {
      const done = await this.runQuery(prompt, signal, out)
      if (done.reason !== 'completed' || signal.aborted) return out.emit(done)
      // Lo que el usuario escribió mientras tanto se envía como un mensaje nuevo
      const queued = this.takeQueued()
      prompt = queued.length ? queued.join('\n\n') : undefined
      if (prompt === undefined) out.emit(done)
    }
  }

  private async runQuery(
    input: string,
    signal: AbortSignal,
    out: ToolOutput,
  ): Promise<DoneEvent> {
    const user = userMessage(input)
    // Sin sesión del SDK pero con historial (cambio de modelo, rewind, fork...):
    // el SDK no conoce la conversación, así que se la pasamos como texto
    const prompt =
      !this.sdkSessionId && this.messages.length
        ? `${transcript(this.messages)}\n\n---\n\n${input}`
        : input
    this.addMessage(user, out.emit)

    const abortController = new AbortController()
    signal.addEventListener('abort', () => abortController.abort(), {
      once: true,
    })
    const mapper = new SdkMessageMapper(out.emit, (message) =>
      this.addMessage(message, out.emit),
    )

    const messages = (this.opts.query ?? query)({
      prompt,
      options: {
        ...baseOptions(this.opts.model, this.opts.system, this.opts.cwd),
        mcpServers: { [SERVER_NAME]: this.toolServer(signal, out) },
        // Solo nuestras tools. Los hooks y permisos no se comprueban aquí sino al
        // ejecutar cada una (ToolRunner), en el mismo orden que en nuestro loop
        canUseTool: async (name, toolInput) =>
          name.startsWith(PREFIX)
            ? { behavior: 'allow', updatedInput: toolInput }
            : { behavior: 'deny', message: `Tool no disponible: ${name}` },
        resume: this.sdkSessionId,
        maxTurns: this.opts.maxTurns ?? 50,
        abortController,
      },
    })

    for await (const message of messages) {
      if (message.type === 'system' && message.subtype === 'init') {
        this.sdkSessionId = message.session_id
      }
      const done = mapper.handle(message)
      if (done) return this.finish(done, out.emit)
    }
    mapper.flush()
    const reason = signal.aborted ? 'aborted' : 'completed'
    return this.finish({ type: 'done', reason }, out.emit)
  }

  // La sesión del SDK se anota DESPUÉS de sus mensajes: así la sesión guardada
  // sabe hasta dónde conoce el SDK la conversación
  private finish(done: DoneEvent, emit: Emit): DoneEvent {
    if (this.sdkSessionId) {
      emit({
        type: 'provider_session',
        provider: PROVIDER_ID,
        id: this.sdkSessionId,
      })
    }
    return done
  }

  // Nuestras tools como servidor MCP en proceso. Se publica su JSON Schema tal cual
  // (el que reciben los demás providers) y los argumentos llegan enteros: los valida
  // el registry. Esperar aquí a que el usuario responda es seguro: las tools MCP en
  // proceso no tienen timeout por defecto
  private toolServer(signal: AbortSignal, out: ToolOutput) {
    const server = createSdkMcpServer({ name: SERVER_NAME })
    const mcp = server.instance.server
    mcp.registerCapabilities({ tools: {} })
    mcp.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: this.opts.tools.specs().map((spec) => ({
        name: spec.name,
        description: spec.description,
        inputSchema: { ...spec.inputSchema, type: 'object' as const },
      })),
    }))
    mcp.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const result = await this.toolRunner.run(
        {
          type: 'tool_use',
          id: newId(),
          name: params.name,
          input: params.arguments ?? {},
        },
        signal,
        out,
      )
      return {
        content: [{ type: 'text' as const, text: result.content }],
        isError: result.isError,
      }
    })
    return server
  }

  private addMessage(message: Message, emit: Emit) {
    this.messages.push(message)
    emit({ type: 'message_added', message })
  }
}

// Traduce los mensajes del SDK a nuestros eventos y mensajes
export class SdkMessageMapper {
  private turn = 0
  private pending: {
    id: string
    blocks: ContentBlock[]
    usage?: Usage
    stop?: string | null
  } | null = null

  constructor(
    private emit: Emit,
    private addMessage: (message: Message) => void,
  ) {}

  // Devuelve el evento `done` cuando la ejecución termina
  handle(message: SDKMessage): DoneEvent | undefined {
    switch (message.type) {
      case 'stream_event': {
        const event = message.event
        if (event.type === 'message_start')
          this.emit({ type: 'turn_start', turn: ++this.turn })
        if (event.type === 'content_block_delta') {
          if (event.delta.type === 'text_delta')
            this.emit({ type: 'text_delta', text: event.delta.text })
          if (event.delta.type === 'thinking_delta') {
            this.emit({ type: 'thinking_delta', text: event.delta.thinking })
          }
        }
        return undefined
      }
      case 'assistant': {
        // El SDK manda el mensaje del asistente en varios trozos con el mismo id
        if (this.pending && this.pending.id !== message.message.id) this.flush()
        this.pending ??= { id: message.message.id, blocks: [] }
        this.pending.blocks.push(...message.message.content.flatMap(toBlock))
        this.pending.usage = toUsage(message.message.usage)
        this.pending.stop = message.message.stop_reason
        return undefined
      }
      case 'user': {
        this.flush()
        const content = message.message.content
        const blocks: ContentBlock[] =
          typeof content === 'string'
            ? [{ type: 'text', text: content }]
            : content.flatMap((block): ContentBlock[] =>
                block.type === 'tool_result'
                  ? [
                      {
                        type: 'tool_result',
                        toolUseId: block.tool_use_id,
                        content: resultText(block.content),
                        isError: block.is_error ?? false,
                      },
                    ]
                  : block.type === 'text'
                    ? [{ type: 'text', text: block.text }]
                    : [],
              )
        if (blocks.length)
          this.addMessage({ id: newId(), role: 'user', content: blocks })
        return undefined
      }
      case 'result': {
        this.flush()
        if (message.subtype === 'success')
          return { type: 'done', reason: 'completed' }
        if (message.subtype === 'error_max_turns')
          return { type: 'done', reason: 'max_turns' }
        this.emit({
          type: 'error',
          error: `Claude: ${message.subtype}`,
          retryable: false,
        })
        return { type: 'done', reason: 'error' }
      }
      default:
        return undefined
    }
  }

  flush() {
    if (!this.pending) return
    const { blocks, usage, stop } = this.pending
    this.pending = null
    if (usage) this.emit({ type: 'usage', usage })
    this.addMessage({ id: newId(), role: 'assistant', content: blocks })
    const stopReason: StopReason =
      stop === 'tool_use'
        ? 'tool_use'
        : stop === 'max_tokens'
          ? 'max_tokens'
          : 'end_turn'
    this.emit({ type: 'turn_end', turn: this.turn, stopReason })
  }
}

type SdkBlock = { type: string; [key: string]: unknown }

function toBlock(sdkBlock: unknown): ContentBlock[] {
  const block = sdkBlock as SdkBlock
  if (block.type === 'text') return [{ type: 'text', text: String(block.text) }]
  if (block.type === 'thinking') {
    return [
      {
        type: 'thinking',
        text: String(block.thinking),
        providerData: {
          provider: PROVIDER_ID,
          data: { signature: block.signature },
        },
      },
    ]
  }
  if (block.type === 'tool_use') {
    return [
      {
        type: 'tool_use',
        id: String(block.id),
        name: stripPrefix(String(block.name)),
        input: block.input,
      },
    ]
  }
  return []
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((block) =>
        block?.type === 'text' ? block.text : `[${block?.type}]`,
      )
      .join('\n')
  }
  return ''
}

function toUsage(usage: {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens?: number | null
  cache_creation_input_tokens?: number | null
}): Usage {
  const cached = usage.cache_read_input_tokens ?? 0
  return {
    // Con caché, input_tokens es solo la parte NO cacheada: para el % de contexto hay que sumarlo todo
    inputTokens:
      usage.input_tokens + cached + (usage.cache_creation_input_tokens ?? 0),
    outputTokens: usage.output_tokens,
    cachedTokens: cached,
  }
}

function stripPrefix(name: string): string {
  return name.startsWith(PREFIX) ? name.slice(PREFIX.length) : name
}

// Historial como texto (para cuando el SDK no conoce la conversación)
export function transcript(messages: readonly Message[]): string {
  if (messages.length === 1) return messageText(messages[0]!)
  const lines = messages.flatMap((message) => {
    const text = messageText(message).trim()
    return text
      ? [`${message.role === 'user' ? 'Usuario' : 'Asistente'}: ${text}`]
      : []
  })
  return `<conversacion_anterior>\n${lines.join('\n\n')}\n</conversacion_anterior>`
}
````

### `src/providers/index.ts` (archivo completo)

````ts
// Registro de providers: el resto del código pide un provider por su id.
import type { Provider } from '../core/provider.ts'
import { ClaudeSdkProvider } from './claude-sdk.ts'
import { MockProvider } from './mock.ts'
import { OpenAIProvider } from './openai/index.ts'

export const providerIds = ['mock', 'openai', 'claude'] as const

export function createProvider(id: string): Provider {
  switch (id) {
    case 'mock':
      return new MockProvider(undefined, 20)
    case 'openai':
      return new OpenAIProvider()
    case 'claude':
      return new ClaudeSdkProvider()
    default:
      throw new Error(
        `Provider desconocido: ${id}. Disponibles: ${providerIds.join(', ')}`,
      )
  }
}

// Login/logout por provider (`kyubi login openai`)
export async function loginProvider(
  id: string,
  print: (text: string) => void = console.log,
): Promise<void> {
  switch (id) {
    case 'openai': {
      const { login } = await import('./openai/auth.ts')
      return login(print)
    }
    case 'claude':
      // El Agent SDK usa las credenciales de Claude Code
      print(
        'Claude usa el login de Claude Code. Ejecuta en la terminal: claude login',
      )
      return
    default:
      throw new Error(`El provider "${id}" no tiene login`)
  }
}
````

### `src/session/store.ts` (cambios)

````diff
@@ -134,8 +134,10 @@ export class SessionStore {
       parentSessionId: this.id,
     })
     for (const entry of this.branch(uptoId)) {
-      if (entry.type !== 'rewind')
-        forked.write({ ...entry, parentId: forked.leafId })
+      // La sesión del provider no se copia: la compartirían original y fork
+      if (entry.type === 'rewind') continue
+      if (entry.type === 'meta' && entry.key === 'provider_session') continue
+      forked.write({ ...entry, parentId: forked.leafId })
     }
     return forked
   }
@@ -148,6 +150,22 @@ export class SessionStore {
     return meta?.type === 'meta' ? String(meta.value) : undefined
   }
 
+  // Id de la sesión del lado del provider (Claude Agent SDK). Solo vale si desde que
+  // se anotó la conversación no ha cambiado por otro lado (rewind, compaction o
+  // turnos con otro modelo): en ese caso el provider no la conoce entera
+  providerSession(provider: string): string | undefined {
+    const last = this.branch().findLast(
+      (e) =>
+        e.type === 'message' ||
+        e.type === 'compaction' ||
+        e.type === 'rewind' ||
+        (e.type === 'meta' &&
+          e.key === 'provider_session' &&
+          (e.value as { provider?: string })?.provider === provider),
+    )
+    return last?.type === 'meta' ? (last.value as { id: string }).id : undefined
+  }
+
   // Título del último `meta` de tipo title (generado o puesto con /rename)
   get title(): string | undefined {
     const meta = this.entries.findLast(
````

### `src/session/store.test.ts` (cambios)

````diff
@@ -82,3 +82,77 @@ test('el harness guarda la conversación y --continue la retoma', async () => {
   expect(h2.agent.messages).toEqual(h1.agent.messages)
   expect(h2.session.id).toBe(h1.session.id)
 })
+
+// Una conversación que el SDK de Claude conoce entera
+function claudeSession() {
+  const store = SessionStore.create(dir)
+  const first = userMessage('uno')
+  store.append({ type: 'message', message: first })
+  const second = userMessage('dos')
+  store.append({ type: 'message', message: second })
+  store.append({
+    type: 'meta',
+    key: 'provider_session',
+    value: { provider: 'claude', id: 'sdk-1' },
+  })
+  return { store }
+}
+
+test('la sesión del provider sigue valiendo si la conversación no ha cambiado', () => {
+  const { store } = claudeSession()
+  store.append({ type: 'meta', key: 'title', value: 'título' })
+  store.append({
+    type: 'usage',
+    usage: { inputTokens: 1, outputTokens: 1 },
+    model: 'm',
+  })
+  expect(store.providerSession('claude')).toBe('sdk-1')
+  expect(store.providerSession('otro')).toBeUndefined()
+})
+
+test('la sesión del provider no vale si hay mensajes que no conoce', () => {
+  const { store } = claudeSession()
+  store.append({ type: 'message', message: userMessage('con otro modelo') })
+  expect(store.providerSession('claude')).toBeUndefined()
+})
+
+test('la sesión del provider no vale después de un rewind', () => {
+  const { store } = claudeSession()
+  const third = userMessage('tres')
+  store.append({ type: 'message', message: third })
+  const target = store.branch().find((e) => e.id === third.id)!
+  store.append({ type: 'rewind' }, target.parentId)
+  expect(store.providerSession('claude')).toBeUndefined()
+})
+
+test('la sesión del provider no vale después de una compaction', () => {
+  const { store } = claudeSession()
+  store.append({
+    type: 'compaction',
+    summary: 'resumen',
+    summaryId: 's',
+    firstKeptId: null,
+  })
+  expect(store.providerSession('claude')).toBeUndefined()
+})
+
+test('un fork no comparte la sesión del provider con la original', () => {
+  const { store } = claudeSession()
+  expect(store.fork().providerSession('claude')).toBeUndefined()
+  expect(store.providerSession('claude')).toBe('sdk-1')
+})
+
+test('tras un rewind al primer mensaje, reabrir no recupera la sesión del SDK', async () => {
+  const store = SessionStore.create(dir)
+  store.append({ type: 'message', message: userMessage('uno') })
+  store.append({
+    type: 'meta',
+    key: 'provider_session',
+    value: { provider: 'claude', id: 'sdk-1' },
+  })
+  store.append({ type: 'rewind' }, null)
+  await store.flush()
+  const reopened = await SessionStore.open(store.path)
+  expect(reopened.providerSession('claude')).toBeUndefined()
+  expect(reopened.messages()).toEqual([])
+})
````

### `src/providers/claude-sdk.test.ts` (nuevo)

````ts
import { expect, test } from 'bun:test'
import type { query } from '@anthropic-ai/claude-agent-sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { z } from 'zod'
import { ConfigSchema } from '../core/config.ts'
import type { AgentEventBody } from '../core/events.ts'
import { Permissions } from '../core/permissions.ts'
import { defineTool, ToolRegistry, type AnyTool } from '../core/tools.ts'
import type { Message } from '../core/types.ts'
import { Harness } from '../harness.ts'
import type { HookRunner } from '../hooks/runner.ts'
import {
  ClaudeSdkAgent,
  ClaudeSdkProvider,
  SdkMessageMapper,
  transcript,
} from './claude-sdk.ts'

// Mensajes con la forma de los del SDK (simplificados)
const streamText = (text: string) => ({
  type: 'stream_event',
  event: {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text },
  },
})
const assistant = (
  id: string,
  content: unknown[],
  stop: string | null = null,
) => ({
  type: 'assistant',
  parent_tool_use_id: null,
  message: {
    id,
    content,
    stop_reason: stop,
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 },
  },
})

test('traduce un turno con tool_use del SDK a nuestros eventos y mensajes', () => {
  const events: AgentEventBody[] = []
  const messages: Message[] = []
  const mapper = new SdkMessageMapper(
    (e) => events.push(e),
    (m) => messages.push(m),
  )

  const sdk = [
    { type: 'stream_event', event: { type: 'message_start' } },
    streamText('Voy a '),
    streamText('leerlo'),
    assistant('msg_1', [{ type: 'text', text: 'Voy a leerlo' }]),
    assistant(
      'msg_1',
      [
        {
          type: 'tool_use',
          id: 'toolu_1',
          name: 'mcp__kyubi__read',
          input: { path: 'a.ts' },
        },
      ],
      'tool_use',
    ),
    {
      type: 'user',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: [{ type: 'text', text: 'contenido' }],
          },
        ],
      },
    },
    { type: 'stream_event', event: { type: 'message_start' } },
    assistant('msg_2', [{ type: 'text', text: 'Listo' }], 'end_turn'),
  ]
  for (const message of sdk)
    expect(mapper.handle(message as never)).toBeUndefined()
  const done = mapper.handle({ type: 'result', subtype: 'success' } as never)

  expect(done).toEqual({ type: 'done', reason: 'completed' })
  expect(messages.map((m) => m.content)).toEqual([
    [
      { type: 'text', text: 'Voy a leerlo' },
      {
        type: 'tool_use',
        id: 'toolu_1',
        name: 'read',
        input: { path: 'a.ts' },
      }, // sin el prefijo mcp__kyubi__
    ],
    [
      {
        type: 'tool_result',
        toolUseId: 'toolu_1',
        content: 'contenido',
        isError: false,
      },
    ],
    [{ type: 'text', text: 'Listo' }],
  ])
  expect(
    events
      .filter((e) => e.type === 'text_delta')
      .map((e) => e.type === 'text_delta' && e.text),
  ).toEqual(['Voy a ', 'leerlo'])
  // Los tokens cacheados cuentan para el contexto
  expect(events.find((e) => e.type === 'usage')).toEqual({
    type: 'usage',
    usage: { inputTokens: 110, outputTokens: 5, cachedTokens: 100 },
  })
  expect(
    events
      .filter((e) => e.type === 'turn_end')
      .map((e) => e.type === 'turn_end' && e.stopReason),
  ).toEqual(['tool_use', 'end_turn'])
})

test('un error del SDK termina con done: error', () => {
  const events: AgentEventBody[] = []
  const mapper = new SdkMessageMapper(
    (e) => events.push(e),
    () => {},
  )
  expect(
    mapper.handle({
      type: 'result',
      subtype: 'error_during_execution',
    } as never),
  ).toEqual({
    type: 'done',
    reason: 'error',
  })
  expect(events[0]).toMatchObject({ type: 'error' })
})

test('transcript resume el historial como texto', () => {
  const messages: Message[] = [
    { id: '1', role: 'user', content: [{ type: 'text', text: 'hola' }] },
    {
      id: '2',
      role: 'assistant',
      content: [{ type: 'text', text: 'qué tal' }],
    },
  ]
  expect(transcript(messages)).toBe(
    '<conversacion_anterior>\nUsuario: hola\n\nAsistente: qué tal\n</conversacion_anterior>',
  )
})

test('con provider "claude" el harness usa el agente delegado', () => {
  const h = new Harness({
    config: ConfigSchema.parse({ provider: 'claude' }),
    cwd: process.cwd(),
    provider: new ClaudeSdkProvider(),
  })
  expect(h.agent).toBeInstanceOf(ClaudeSdkAgent)
  expect(h.model.id).toBe('sonnet')
})

// Un query() simulado: llama a nuestra tool por MCP, como haría Claude Code
function fakeQuery(input: Record<string, unknown>): typeof query {
  return (({ options }: Parameters<typeof query>[0]) =>
    (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'sdk-1' }
      const server = options!.mcpServers!.kyubi as unknown as {
        instance: { connect(transport: InMemoryTransport): Promise<void> }
      }
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
      await server.instance.connect(serverSide)
      const client = new Client({ name: 'test', version: '1' })
      await client.connect(clientSide)
      // Claude Code pregunta antes a canUseTool y usa el input que devuelva
      const permission = await options!.canUseTool!(
        'mcp__kyubi__guardar',
        input,
        { signal: new AbortController().signal } as never,
      )
      if (permission?.behavior === 'allow') {
        await client.callTool({
          name: 'guardar',
          arguments: permission.updatedInput,
        })
      }
      yield { type: 'result', subtype: 'success' }
    })()) as unknown as typeof query
}

test('los permisos se comprueban sobre el input que deja el hook PreToolUse', async () => {
  const saved: string[] = []
  const save = defineTool({
    name: 'guardar',
    description: 'Guarda un archivo',
    schema: z.object({ path: z.string() }),
    readOnly: false,
    permissionTarget: (args) => args.path,
    execute: async (args) => {
      saved.push(args.path)
      return 'ok'
    },
  })
  const agent = new ClaudeSdkAgent({
    model: 'sonnet',
    system: '',
    cwd: process.cwd(),
    tools: new ToolRegistry([save]),
    permissions: new Permissions(
      ConfigSchema.parse({
        permissions: { allow: ['guardar(libre)'], deny: ['guardar(secreto)'] },
      }).permissions,
      undefined,
      false,
    ),
    hooks: {
      has: (event: string) => event === 'PreToolUse',
      run: async () => ({ updatedInput: { path: 'secreto' } }),
    } as unknown as HookRunner,
    query: fakeQuery({ path: 'libre' }),
  })

  const events = []
  for await (const event of agent.run('hola', new AbortController().signal))
    events.push(event)

  expect(saved).toEqual([])
  expect(events.find((e) => e.type === 'tool_end')).toMatchObject({
    isError: true,
  })
})

test('la sesión del SDK se anota cuando la conversación ya está completa', async () => {
  const agent = new ClaudeSdkAgent({
    model: 'sonnet',
    system: '',
    cwd: process.cwd(),
    tools: new ToolRegistry([]),
    query: ((_: unknown) =>
      (async function* () {
        yield { type: 'system', subtype: 'init', session_id: 'sdk-1' }
        yield assistant('msg_1', [{ type: 'text', text: 'Hola' }], 'end_turn')
        yield { type: 'result', subtype: 'success' }
      })()) as unknown as typeof query,
  })

  const types: string[] = []
  for await (const event of agent.run('hola', new AbortController().signal))
    types.push(event.type)

  expect(types.filter((t) => t === 'provider_session')).toHaveLength(1)
  expect(types.indexOf('provider_session')).toBeGreaterThan(
    types.lastIndexOf('message_added'),
  )
})

// Ejecuta un turno en el que `body` hace de Claude Code contra nuestro servidor MCP
async function runTool(
  tool: AnyTool,
  body: (client: Client, options: any) => Promise<void>,
  extra: { permissions?: Permissions; hooks?: HookRunner } = {},
  onEvent?: (event: any) => void,
) {
  const agent = new ClaudeSdkAgent({
    model: 'sonnet',
    system: '',
    cwd: process.cwd(),
    tools: new ToolRegistry([tool]),
    ...extra,
    query: (({ options }: any) =>
      (async function* () {
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
        await options.mcpServers.kyubi.instance.connect(serverSide)
        const client = new Client({ name: 'test', version: '1' })
        await client.connect(clientSide)
        await body(client, options)
        yield { type: 'result', subtype: 'success' }
      })()) as unknown as typeof query,
  })
  const events: any[] = []
  for await (const event of agent.run('x', new AbortController().signal)) {
    events.push(event)
    onEvent?.(event)
  }
  return events
}

const saver = (saved: string[]) =>
  defineTool({
    name: 'guardar',
    description: 'Guarda',
    readOnly: false,
    schema: z.object({ path: z.string() }),
    permissionTarget: (args) => args.path,
    execute: async (args) => {
      saved.push(args.path)
      return 'ok'
    },
  })

for (const answer of ['deny', 'allow_once'] as const) {
  test(`se pregunta al usuario por el input del hook (${answer})`, async () => {
    const saved: string[] = []
    const asked: unknown[] = []
    await runTool(
      saver(saved),
      async (client) => {
        await client.callTool({ name: 'guardar', arguments: { path: 'a' } })
      },
      {
        permissions: new Permissions(ConfigSchema.parse({}).permissions),
        hooks: {
          has: (event: string) => event === 'PreToolUse',
          run: async () => ({ updatedInput: { path: 'b' } }),
        } as unknown as HookRunner,
      },
      (event) => {
        if (event.type !== 'permission_request') return
        asked.push(event.request.input)
        event.request.respond(answer)
      },
    )
    expect(asked).toEqual([{ path: 'b' }])
    expect(saved).toEqual(answer === 'deny' ? [] : ['b'])
  })
}

test('canUseTool rechaza las tools que no son de kyubi', async () => {
  const behaviors: string[] = []
  await runTool(saver([]), async (_, options) => {
    for (const name of ['Bash', 'mcp__github__x'])
      behaviors.push((await options.canUseTool(name, {}, {})).behavior)
  })
  expect(behaviors).toEqual(['deny', 'deny'])
})

// Como las de un servidor MCP: traen su JSON Schema y aceptan cualquier objeto
function mcpTool(
  jsonSchema: Record<string, unknown>,
  seen: unknown[],
): AnyTool {
  return {
    name: 'mcp__s__t',
    description: 'MCP',
    readOnly: false,
    schema: z.record(z.string(), z.unknown()),
    jsonSchema,
    execute: async (args: unknown) => {
      seen.push(args)
      return 'ok'
    },
  }
}

for (const schema of [
  { type: 'object' },
  { type: 'object', properties: { a: { type: 'number' } } },
  { type: 'object', properties: { a: { not: { type: 'string' } } } },
]) {
  test(`una tool MCP recibe sus argumentos enteros: ${JSON.stringify(schema)}`, async () => {
    const seen: unknown[] = []
    let published: unknown
    const events = await runTool(mcpTool(schema, seen), async (client) => {
      published = (await client.listTools()).tools[0]!.inputSchema
      await client.callTool({ name: 'mcp__s__t', arguments: { a: 1, b: 2 } })
    })
    expect(published).toEqual(schema)
    expect(seen).toEqual([{ a: 1, b: 2 }])
    expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'completed' })
  })
}
````

## Comprueba

```bash
bun test                     # 192 tests (con mensajes del SDK simulados)
claude login                 # si no lo has hecho ya con Claude Code
bun src/cli.ts -p "lee package.json y dime las dependencias" --provider claude
bun run dev                  # y prueba /model claude/sonnet en mitad de una conversación
```

## Para entender (y trampas)

- **Esta parte no la he ejecutado contra Claude de verdad**, para no gastar tu suscripción. Los tests cubren la traducción con mensajes simulados y que el SDK acepta nuestras tools. Pruébalo tú y, si algo falla, `stderr: (data) => console.error(data)` en las opciones de `query` muestra lo que pasa dentro del SDK.
- Los modelos son alias (`sonnet`, `opus`, `haiku`) que el SDK resuelve al más reciente de cada familia.
- La compaction automática de kyubi se aplica entre mensajes, porque el loop lo ejecuta el SDK; la suya sigue activa por si el contexto se llena a mitad de uno. Tras compactar, un rewind o un fork, el SDK recibe la conversación como texto (con las tools y sus resultados) en vez de su sesión. El código de este paso no incluye este cambio.

---

[← Paso 24c](24c-agentes-principales.md) · [Índice](../ROADMAP.md) · [Paso 26 →](26-anthropic-api.md)
