[← Paso 27](27-copilot.md) · [Índice](../ROADMAP.md) · [Índice](../ROADMAP.md)

# Paso 28 — Codex como agente delegado (opcional)

*Fase G — Más providers*

**Objetivo**: comparar dos formas de delegar el loop. Este paso es opcional: con tu suscripción de ChatGPT ya tienes los modelos de Codex con **tu** loop (paso 6). Aquí, en cambio, el loop, las tools y el sandbox son los de Codex.

El Codex SDK lanza Codex CLI por debajo (el binario viene con el paquete) y usa su login (`codex login`). `CodexAgent` implementa `AgentRunner`, así que la UI, los comandos y las sesiones funcionan sin cambios.

### La gran diferencia con el paso 25

| | Claude Agent SDK (paso 25) | Codex SDK (este paso) |
|---|---|---|
| Tools | las nuestras, por un servidor MCP en proceso | las de Codex (shell, parches...) |
| Permisos | los nuestros, con `canUseTool` | no puede preguntar: lo protege su **sandbox** |
| Hooks | sí (por el `ToolRunner`) | no |
| Eventos | texto token a token | un evento por acción terminada |

Como Codex no puede preguntar, los límites se traducen a su sandbox: es `read-only` en modo `plan` **o si el agente no tiene `write`, `edit` y `bash`** (paso 24c), y `workspace-write` (solo puede escribir dentro del proyecto) en el resto. La lista `tools` no puede filtrar las tools de Codex y con él no hay delegación: el sandbox es el único límite. Cada acción de Codex (un comando, un cambio de archivos, una búsqueda...) se muestra en la UI como una tool, y su lista de tareas aparece en el mismo panel que las nuestras. Pero las decide y ejecuta Codex: kyubi solo las enseña.

Codex no admite un system prompt propio, así que las instrucciones de kyubi van delante del primer mensaje. Su thread se guarda en la sesión (`provider_session`) para retomarlo con `--continue`.

**Inyección de dependencias**: `CodexAgent` recibe el cliente del SDK como opción (`codex`). Los tests le pasan uno falso que devuelve eventos preparados, así se prueba toda la traducción sin ejecutar Codex.

## Instala

````bash
bun add @openai/codex-sdk
````

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `src/harness.ts` (cambios)

````diff
@@ -44,6 +44,7 @@ import {
   ClaudeSdkAgent,
   PROVIDER_ID as CLAUDE_ID,
 } from './providers/claude-sdk.ts'
+import { CodexAgent, PROVIDER_ID as CODEX_ID } from './providers/codex-sdk.ts'
 import { createProvider } from './providers/index.ts'
 import {
   loadSkills,
@@ -199,7 +200,7 @@ export class Harness {
       this.system += `\n\n# Contexto de los hooks\n\n${result.additionalContext}`
       this.agent = this.createAgent(
         this.agent.messages,
-        this.session.providerSession(CLAUDE_ID),
+        this.session.providerSession(this.provider.id),
       )
     }
   }
@@ -247,7 +248,7 @@ export class Harness {
     this.tasks.tasks = this.session.tasks()
     this.agent = this.createAgent(
       this.session.messages(),
-      this.session.providerSession(CLAUDE_ID),
+      this.session.providerSession(this.provider.id),
     )
 
     for (const tool of worktreeTools(
@@ -283,6 +284,8 @@ export class Harness {
       this.config.defaultAgent ??
       (this.primaryAgents.includes(defaultAgent) ? undefined : 'kyubi')
     if (initial !== undefined) {
+      // Codex solo recibe las instrucciones al empezar su thread: con otro agente, thread nuevo
+      const sameAgent = initial === (this.session.agent ?? 'kyubi')
       this.switchAgent(initial)
       // Lo pedido en la línea de comandos manda sobre el agente
       if (opts.flags?.model) {
@@ -292,7 +295,7 @@ export class Harness {
       if (opts.flags?.mode) this.permissions.mode = this.baseMode!
       this.agent = this.createAgent(
         this.agent.messages,
-        this.session.providerSession(CLAUDE_ID),
+        sameAgent ? this.session.providerSession(this.provider.id) : undefined,
       )
     }
   }
@@ -563,6 +566,10 @@ export class Harness {
       // El SDK hace su propia compaction: no le pasamos maybeCompact
       return new ClaudeSdkAgent({ ...opts, ...shared })
     }
+    if (opts.provider.id === CODEX_ID) {
+      // Codex usa sus tools y su sandbox: no recibe las nuestras ni los hooks
+      return new CodexAgent({ ...opts, permissions: this.permissions })
+    }
     return new Agent({
       ...opts,
       ...shared,
@@ -615,7 +622,7 @@ export class Harness {
     this.usage.reset()
     this.agent = this.createAgent(
       session.messages(),
-      session.providerSession(CLAUDE_ID),
+      session.providerSession(this.provider.id),
     )
   }
 
````

### `src/providers/codex-sdk.ts` (nuevo)

````ts
// Codex como agente delegado, a través del Codex SDK (lanza Codex CLI por debajo
// con tu login de ChatGPT: `codex login`).
//
// Compáralo con el paso 25 (Claude Agent SDK). Allí le dábamos NUESTRAS tools al SDK
// y nuestros permisos decidían cada llamada. El Codex SDK no permite ninguna de las
// dos cosas: Codex usa sus propias tools (shell, aplicar parches...) y no puede
// preguntar nada durante la ejecución. Lo que nos protege es su SANDBOX:
//   - modo plan       → sandbox "read-only"
//   - agente sin write, edit o bash en sus tools → "read-only"
//   - el resto        → "workspace-write" (solo puede escribir dentro del proyecto)
// Nuestros hooks y nuestras reglas de permisos NO se aplican aquí. Es el precio de
// delegar el loop: lo verás en la UI, que muestra lo que hizo Codex, pero no lo decide.
//
// Para el loop propio con la misma suscripción ya tienes el provider `openai` (paso 6).
import {
  Codex,
  type ThreadEvent,
  type ThreadItem,
  type ThreadOptions,
} from '@openai/codex-sdk'
import type { AgentRunner } from '../core/agent.ts'
import { Channel } from '../core/channel.ts'
import type { AgentEvent, AgentEventBody } from '../core/events.ts'
import type { Permissions } from '../core/permissions.ts'
import type {
  ModelInfo,
  Provider,
  ProviderEvent,
  StreamRequest,
} from '../core/provider.ts'
import type { Task } from '../core/tasks.ts'
import { errorMessage, type ToolRegistry } from '../core/tools.ts'
import { newId, userMessage, type Message, type Usage } from '../core/types.ts'
import { transcript } from './claude-sdk.ts'

export const PROVIDER_ID = 'codex'

type Emit = (event: AgentEventBody) => void

// Lo que usamos del SDK. Los tests pasan una versión falsa (inyección de dependencias).
export type CodexClient = Pick<Codex, 'startThread' | 'resumeThread'>

// "default" = el modelo que tenga configurado Codex CLI (~/.codex/config.toml)
const MODELS: ModelInfo[] = [
  {
    id: 'default',
    name: 'Modelo por defecto de Codex',
    contextWindow: 272_000,
    maxOutputTokens: 128_000,
  },
  {
    id: 'gpt-5.2-codex',
    name: 'GPT-5.2 Codex',
    contextWindow: 272_000,
    maxOutputTokens: 128_000,
  },
]

function threadOptions(
  model: string,
  cwd: string,
  readOnly: boolean,
): ThreadOptions {
  return {
    model: model === 'default' ? undefined : model,
    workingDirectory: cwd,
    skipGitRepoCheck: true,
    sandboxMode: readOnly ? 'read-only' : 'workspace-write',
    approvalPolicy: 'never', // el SDK no puede preguntar: lo que el sandbox permite, se hace
  }
}

// Un turno sin herramientas que escriban, para títulos y resúmenes de compaction
export class CodexProvider implements Provider {
  readonly id = PROVIDER_ID

  constructor(private codex: CodexClient = new Codex()) {}

  models(): ModelInfo[] {
    return MODELS
  }

  async *stream(
    req: StreamRequest,
    signal: AbortSignal,
  ): AsyncIterable<ProviderEvent> {
    const thread = this.codex.startThread(
      threadOptions(req.model, process.cwd(), true),
    )
    const prompt = `${req.system}\n\n${transcript(req.messages)}`
    const turn = await thread.run(prompt, { signal })
    yield { type: 'text_delta', text: turn.finalResponse }
    if (turn.usage) yield { type: 'usage', usage: toUsage(turn.usage) }
    yield { type: 'done', stopReason: 'end_turn' }
  }
}

export type CodexAgentOptions = {
  model: string
  cwd: string
  system: string
  permissions?: Permissions
  tools?: ToolRegistry // las del agente: deciden el sandbox
  agentId?: string
  parentAgentId?: string
  messages?: Message[]
  sdkSessionId?: string // id del thread de Codex, para retomarlo
  codex?: CodexClient
}

export class CodexAgent implements AgentRunner {
  readonly id: string
  messages: Message[]
  private threadId: string | undefined
  private queued: string[] = []
  private codex: CodexClient

  constructor(private opts: CodexAgentOptions) {
    this.id = opts.agentId ?? 'main'
    this.messages = opts.messages ?? []
    this.threadId = opts.sdkSessionId
    this.codex = opts.codex ?? new Codex()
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

    this.loop(input, signal, emit)
      .catch((error) => {
        if (signal.aborted) return emit({ type: 'done', reason: 'aborted' })
        emit({ type: 'error', error: errorMessage(error), retryable: false })
        emit({ type: 'done', reason: 'error' })
      })
      .finally(() => channel.close())
    return channel
  }

  private async loop(input: string, signal: AbortSignal, emit: Emit) {
    let prompt: string | undefined = input
    let turn = 0
    while (prompt !== undefined) {
      const ok = await this.runTurn(prompt, ++turn, signal, emit)
      if (!ok) return
      const queued = this.takeQueued()
      prompt = queued.length ? queued.join('\n\n') : undefined
    }
    emit({ type: 'done', reason: 'completed' })
  }

  // Devuelve false si el turno terminó con error o cancelado (ya se ha emitido `done`)
  private async runTurn(
    input: string,
    turn: number,
    signal: AbortSignal,
    emit: Emit,
  ): Promise<boolean> {
    // Un agente sin alguna de estas tools no puede escribir: Codex va en solo lectura
    const { tools, permissions } = this.opts
    const canWrite =
      !tools || ['write', 'edit', 'bash'].every((name) => tools.get(name))
    const readOnly = permissions?.mode === 'plan' || !canWrite
    const options = threadOptions(this.opts.model, this.opts.cwd, readOnly)
    const thread = this.threadId
      ? this.codex.resumeThread(this.threadId, options)
      : this.codex.startThread(options)

    // Codex no admite un system prompt propio: va delante del primer mensaje.
    // Sin thread previo pero con historial (cambio de modelo, rewind...), va como texto.
    let prompt = input
    if (!this.threadId) {
      const history = this.messages.length
        ? `${transcript(this.messages)}\n\n---\n\n`
        : ''
      prompt = `<instrucciones>\n${this.opts.system}\n</instrucciones>\n\n${history}${input}`
    }
    this.addMessage(userMessage(input), emit)

    emit({ type: 'turn_start', turn })
    const texts: string[] = []
    const { events } = await thread.runStreamed(prompt, { signal })
    for await (const event of events) {
      const result = this.handle(event, emit, texts)
      if (result === 'failed') return false
    }
    if (texts.length) {
      this.addMessage(
        {
          id: newId(),
          role: 'assistant',
          content: [{ type: 'text', text: texts.join('\n\n') }],
        },
        emit,
      )
    }
    // Después de los mensajes, como en el paso 25: si no, al retomar se descartaría
    if (this.threadId) {
      emit({
        type: 'provider_session',
        provider: PROVIDER_ID,
        id: this.threadId,
      })
    }
    emit({
      type: 'turn_end',
      turn,
      stopReason: signal.aborted ? 'aborted' : 'end_turn',
    })
    if (signal.aborted) {
      emit({ type: 'done', reason: 'aborted' })
      return false
    }
    return true
  }

  // Eventos de Codex → nuestros eventos. Cada acción de Codex (un comando, un parche...)
  // se muestra como una tool, aunque la haya decidido y ejecutado Codex.
  private handle(
    event: ThreadEvent,
    emit: Emit,
    texts: string[],
  ): 'failed' | void {
    switch (event.type) {
      case 'thread.started':
        this.threadId = event.thread_id
        return
      case 'item.started':
        if (event.item.type === 'command_execution') {
          emit({
            type: 'tool_start',
            toolUseId: event.item.id,
            name: 'bash',
            input: { command: event.item.command },
          })
        }
        return
      case 'item.completed':
        this.completed(event.item, emit, texts)
        return
      case 'turn.completed':
        emit({ type: 'usage', usage: toUsage(event.usage) })
        return
      case 'turn.failed':
        emit({
          type: 'error',
          error: `Codex: ${event.error.message}`,
          retryable: false,
        })
        emit({ type: 'done', reason: 'error' })
        return 'failed'
      case 'error':
        emit({
          type: 'notice',
          level: 'error',
          text: `Codex: ${event.message}`,
        })
        return
    }
  }

  private completed(item: ThreadItem, emit: Emit, texts: string[]) {
    const tool = (
      name: string,
      input: unknown,
      result: string,
      isError = false,
      started = false,
    ) => {
      if (!started)
        emit({ type: 'tool_start', toolUseId: item.id, name, input })
      emit({
        type: 'tool_end',
        toolUseId: item.id,
        name,
        result,
        isError,
        durationMs: 0,
      })
    }
    switch (item.type) {
      case 'agent_message':
        texts.push(item.text)
        emit({ type: 'text_delta', text: item.text })
        break
      case 'reasoning':
        emit({ type: 'thinking_delta', text: item.text })
        break
      case 'command_execution':
        tool(
          'bash',
          { command: item.command },
          item.aggregated_output,
          item.status === 'failed' || (item.exit_code ?? 0) !== 0,
          true, // su tool_start se emitió en item.started
        )
        break
      case 'file_change':
        tool(
          'edit',
          { path: item.changes.map((c) => c.path).join(', ') },
          item.changes.map((c) => `${c.kind}: ${c.path}`).join('\n'),
          item.status === 'failed',
        )
        break
      case 'mcp_tool_call':
        tool(
          `mcp__${item.server}__${item.tool}`,
          item.arguments,
          item.error?.message ?? 'ok',
          Boolean(item.error),
        )
        break
      case 'web_search':
        tool('websearch', { query: item.query }, 'búsqueda hecha por Codex')
        break
      case 'todo_list': {
        // La lista de tareas de Codex se muestra en el mismo panel que las nuestras
        const tasks: Task[] = item.items.map((todo, i) => ({
          id: String(i + 1),
          subject: todo.text,
          status: todo.completed ? 'completed' : 'pending',
        }))
        emit({ type: 'tasks_updated', tasks })
        break
      }
      case 'error':
        emit({ type: 'notice', level: 'error', text: `Codex: ${item.message}` })
        break
    }
  }

  private addMessage(message: Message, emit: Emit) {
    this.messages.push(message)
    emit({ type: 'message_added', message })
  }
}

function toUsage(usage: {
  input_tokens: number
  cached_input_tokens: number
  output_tokens: number
}): Usage {
  return {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cachedTokens: usage.cached_input_tokens,
  }
}
````

### `src/providers/index.ts` (cambios)

````diff
@@ -2,6 +2,7 @@
 import type { Provider } from '../core/provider.ts'
 import { AnthropicProvider } from './anthropic/index.ts'
 import { ClaudeSdkProvider } from './claude-sdk.ts'
+import { CodexProvider } from './codex-sdk.ts'
 import { CopilotProvider } from './copilot/index.ts'
 import { MockProvider } from './mock.ts'
 import { OpenAIProvider } from './openai/index.ts'
@@ -12,6 +13,7 @@ export const providerIds = [
   'claude',
   'anthropic',
   'copilot',
+  'codex',
 ] as const
 
 export function createProvider(id: string): Provider {
@@ -26,6 +28,8 @@ export function createProvider(id: string): Provider {
       return new AnthropicProvider()
     case 'copilot':
       return new CopilotProvider()
+    case 'codex':
+      return new CodexProvider()
     default:
       throw new Error(
         `Provider desconocido: ${id}. Disponibles: ${providerIds.join(', ')}`,
@@ -56,6 +60,12 @@ export async function loginProvider(
         print(`Modelos disponibles en tu plan:\n  ${models.join('\n  ')}`)
       return
     }
+    case 'codex':
+      // El Codex SDK usa las credenciales de Codex CLI
+      print(
+        'Codex usa el login de Codex CLI. Ejecuta en la terminal: bunx @openai/codex login',
+      )
+      return
     case 'claude':
       // El Agent SDK usa las credenciales de Claude Code
       print(
````

### `src/providers/codex-sdk.test.ts` (nuevo)

````ts
import { expect, test } from 'bun:test'
import type { ThreadEvent, ThreadOptions } from '@openai/codex-sdk'
import { ConfigSchema } from '../core/config.ts'
import type { AgentEvent } from '../core/events.ts'
import { Permissions } from '../core/permissions.ts'
import { ToolRegistry } from '../core/tools.ts'
import { messageText } from '../core/types.ts'
import { Harness } from '../harness.ts'
import { CodexAgent, CodexProvider, type CodexClient } from './codex-sdk.ts'

// Un Codex falso: devuelve los eventos que le digamos y apunta cómo se le llamó
function fakeCodex(turns: ThreadEvent[][]) {
  const calls: {
    kind: 'start' | 'resume'
    id?: string
    options: ThreadOptions
    prompt?: string
  }[] = []
  const thread = (call: (typeof calls)[number]) => ({
    async runStreamed(prompt: string) {
      call.prompt = prompt
      const events = turns.shift() ?? []
      return {
        events: (async function* () {
          yield* events
        })(),
      }
    },
    async run() {
      return { items: [], finalResponse: 'Título', usage: null }
    },
  })
  const client = {
    startThread(options: ThreadOptions = {}) {
      const call = { kind: 'start' as const, options }
      calls.push(call)
      return thread(call)
    },
    resumeThread(id: string, options: ThreadOptions = {}) {
      const call = { kind: 'resume' as const, id, options }
      calls.push(call)
      return thread(call)
    },
  } as unknown as CodexClient
  return { client, calls }
}

const usage = {
  input_tokens: 100,
  cached_input_tokens: 40,
  cache_write_input_tokens: 0,
  output_tokens: 20,
  reasoning_output_tokens: 5,
}

const firstTurn: ThreadEvent[] = [
  { type: 'thread.started', thread_id: 'th_1' },
  { type: 'turn.started' },
  {
    type: 'item.completed',
    item: { id: 'r1', type: 'reasoning', text: 'Miro el repo' },
  },
  {
    type: 'item.started',
    item: {
      id: 'c1',
      type: 'command_execution',
      command: 'ls',
      aggregated_output: '',
      status: 'in_progress',
    },
  },
  {
    type: 'item.completed',
    item: {
      id: 'c1',
      type: 'command_execution',
      command: 'ls',
      aggregated_output: 'a.ts',
      exit_code: 0,
      status: 'completed',
    },
  },
  {
    type: 'item.completed',
    item: {
      id: 'f1',
      type: 'file_change',
      changes: [{ path: 'a.ts', kind: 'update' }],
      status: 'completed',
    },
  },
  {
    type: 'item.completed',
    item: {
      id: 't1',
      type: 'todo_list',
      items: [{ text: 'Editar a.ts', completed: true }],
    },
  },
  {
    type: 'item.completed',
    item: { id: 'm1', type: 'agent_message', text: 'He editado a.ts' },
  },
  { type: 'turn.completed', usage },
]

test('traduce los eventos de Codex a los nuestros', async () => {
  const { client, calls } = fakeCodex([firstTurn])
  const agent = new CodexAgent({
    model: 'default',
    cwd: '/proyecto',
    system: 'SISTEMA',
    codex: client,
  })
  const events: AgentEvent[] = await Array.fromAsync(
    agent.run('edita a.ts', new AbortController().signal),
  )

  expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'completed' })
  expect(
    events
      .filter((e) => e.type === 'tool_end')
      .map((e) => e.type === 'tool_end' && [e.name, e.result]),
  ).toEqual([
    ['bash', 'a.ts'],
    ['edit', 'update: a.ts'],
  ])
  expect(events.find((e) => e.type === 'tasks_updated')).toMatchObject({
    tasks: [{ id: '1', subject: 'Editar a.ts', status: 'completed' }],
  })
  expect(events.find((e) => e.type === 'provider_session')).toMatchObject({
    provider: 'codex',
    id: 'th_1',
  })
  expect(events.find((e) => e.type === 'usage')).toMatchObject({
    usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 40 },
  })
  expect(agent.messages.map(messageText)).toEqual([
    'edita a.ts',
    'He editado a.ts',
  ])

  // Primer turno: thread nuevo, sandbox de escritura y nuestras instrucciones delante
  expect(calls[0]).toMatchObject({
    kind: 'start',
    options: {
      workingDirectory: '/proyecto',
      sandboxMode: 'workspace-write',
      approvalPolicy: 'never',
    },
  })
  expect(calls[0]!.options.model).toBeUndefined() // "default" = el de la config de Codex
  expect(calls[0]!.prompt).toStartWith('<instrucciones>\nSISTEMA')
})

test('el segundo mensaje retoma el thread y en modo plan el sandbox es de solo lectura', async () => {
  const { client, calls } = fakeCodex([
    firstTurn,
    [{ type: 'turn.completed', usage }],
  ])
  const permissions = new Permissions({
    mode: 'default',
    allow: [],
    ask: [],
    deny: [],
  })
  const agent = new CodexAgent({
    model: 'gpt-5.2-codex',
    cwd: '.',
    system: 's',
    permissions,
    codex: client,
  })
  await Array.fromAsync(agent.run('uno', new AbortController().signal))
  permissions.mode = 'plan'
  await Array.fromAsync(agent.run('dos', new AbortController().signal))
  expect(calls[1]).toMatchObject({
    kind: 'resume',
    id: 'th_1',
    options: { sandboxMode: 'read-only', model: 'gpt-5.2-codex' },
  })
  expect(calls[1]!.prompt).toBe('dos')
})

test('un turno fallido termina con done: error', async () => {
  const { client } = fakeCodex([
    [{ type: 'turn.failed', error: { message: 'sin login' } }],
  ])
  const agent = new CodexAgent({
    model: 'default',
    cwd: '.',
    system: 's',
    codex: client,
  })
  const events = await Array.fromAsync(
    agent.run('hola', new AbortController().signal),
  )
  expect(events.at(-2)).toMatchObject({
    type: 'error',
    error: 'Codex: sin login',
  })
  expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'error' })
})

test('con provider "codex" el harness usa el agente delegado', () => {
  const { client } = fakeCodex([])
  const h = new Harness({
    config: ConfigSchema.parse({ provider: 'codex' }),
    cwd: process.cwd(),
    provider: new CodexProvider(client),
  })
  expect(h.agent).toBeInstanceOf(CodexAgent)
})

test('un agente sin write, edit o bash va en solo lectura', async () => {
  const { client, calls } = fakeCodex([[{ type: 'turn.completed', usage }]])
  const agent = new CodexAgent({
    model: 'default',
    cwd: '.',
    system: 's',
    tools: new ToolRegistry([]),
    codex: client,
  })
  await Array.fromAsync(agent.run('hola', new AbortController().signal))
  expect(calls[0]!.options.sandboxMode).toBe('read-only')
})
````

## Comprueba

```bash
bun test                       # 223 tests (con un cliente de Codex falso)
bunx codex login               # login de Codex CLI con tu cuenta de ChatGPT
bun src/cli.ts -p "lista los archivos de src" --provider codex
bun run dev                    # y prueba /mode plan: Codex pasa a solo lectura
```

## Para entender (y trampas)

- **No lo he ejecutado contra Codex de verdad** (necesita tu login). El binario sí está comprobado (`codex --version`).
- Un agente de solo lectura puede seguir **leyendo** y ejecutando comandos que no escriban: `read-only` limita lo que cambia, no lo que se ve.
- El modelo `default` es el que tenga configurado Codex CLI en `~/.codex/config.toml`. Con `/model codex/gpt-5.2-codex` eliges otro.
- Reflexión para terminar: un SDK de agente te da un agente completo muy rápido, pero te quita el control de lo que lo hace tuyo (permisos, hooks, tools propias). Por eso el núcleo de kyubi es tu propio loop y los SDKs de agente son adaptadores en los bordes.

---

[← Paso 27](27-copilot.md) · [Índice](../ROADMAP.md) · [Índice](../ROADMAP.md)
