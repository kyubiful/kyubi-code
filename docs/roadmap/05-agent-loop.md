[← Paso 4](04-tools.md) · [Índice](../ROADMAP.md) · [Paso 6 →](06-openai.md)

# Paso 5 — El agent loop ⭐

*Fase A — Núcleo*

**Objetivo**: el corazón del harness. Este es el paso más importante: tómate tu tiempo para entender `agent.ts`.

```
añade el mensaje del usuario
repite hasta maxTurns:
  llama al modelo (streamTurn) y reenvía sus eventos a la UI
  guarda la respuesta del asistente
  si no ha pedido tools → fin
  ejecuta las tools y añade sus resultados como mensaje del usuario
```

Piezas nuevas:

- `src/core/events.ts`: **todo lo que pasa dentro del agente sale como un evento** (`AgentEvent`). La UI, el modo headless, las sesiones y los tests solo escuchan eventos. Cada evento lleva `agentId`, que usarán los subagentes (paso 23). `message_added` permitirá guardar las sesiones sin que el loop sepa nada de archivos.
- `src/core/channel.ts`: una cola asíncrona. `run()` devuelve un `Channel` que el consumidor recorre con `for await`, mientras el loop va empujando eventos con `push()`. Así varias partes (el stream, varias tools en paralelo, los diálogos de permisos) pueden emitir eventos a un único iterador.
- `src/harness.ts`: junta las piezas (provider, tools, agente) y es lo único que usan la TUI y el modo headless. Irá creciendo en casi todos los pasos.

`streamTurn` también reintenta los errores temporales del provider (`ProviderError` con `retryable`), con espera exponencial, pero solo si todavía no se ha emitido nada (si no, el usuario vería texto duplicado).

El guion por defecto del mock aprende un truco: si escribes `echo: algo`, llama a la tool `echo` y luego comenta el resultado. Así puedes ver el loop completo desde el modo headless.

## Instala

No hay dependencias nuevas en este paso.

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `src/harness.ts` (nuevo)

````ts
// El Harness junta todas las piezas (provider, tools, agente...) y es lo único que
// usan la TUI y el modo headless. Si algo se puede hacer desde la TUI, se hace
// llamando a un método de aquí, así que también funciona en headless.
import { Agent } from './core/agent.ts'
import type { AgentEvent } from './core/events.ts'
import type { Provider } from './core/provider.ts'
import { ToolRegistry } from './core/tools.ts'
import { createProvider } from './providers/index.ts'
import { echoTool } from './tools/echo.ts'

export type HarnessOptions = {
  provider: string | Provider // un id, o una instancia (los tests pasan un MockProvider)
  model?: string
  cwd?: string
}

export class Harness {
  readonly provider: Provider
  readonly model: string
  readonly cwd: string
  readonly tools: ToolRegistry
  readonly agent: Agent

  constructor(opts: HarnessOptions) {
    this.provider =
      typeof opts.provider === 'string'
        ? createProvider(opts.provider)
        : opts.provider
    this.model = opts.model ?? this.provider.models()[0]!.id
    this.cwd = opts.cwd ?? process.cwd()
    this.tools = new ToolRegistry([echoTool])
    this.agent = new Agent({
      provider: this.provider,
      model: this.model,
      tools: this.tools,
      system: 'Eres un asistente de programación.',
      cwd: this.cwd,
    })
  }

  // Lo que pasa cuando el usuario envía un mensaje
  submit(text: string, signal: AbortSignal): AsyncIterable<AgentEvent> {
    return this.agent.run(text, signal)
  }
}
````

### `src/headless.ts` (archivo completo)

````ts
// Modo headless: `kyubi -p "prompt"`. Sin TUI.
// La respuesta va a stdout y el resto (tools, errores) a stderr, así puedes
// redirigir la respuesta a un archivo sin mezclarla con el progreso.
import { Harness } from './harness.ts'

export type HeadlessOptions = {
  prompt: string
  provider: string
  model?: string
}

export async function runHeadless(opts: HeadlessOptions): Promise<void> {
  const harness = new Harness({ provider: opts.provider, model: opts.model })
  const controller = new AbortController()
  process.once('SIGINT', () => controller.abort())

  let ok = true
  for await (const ev of harness.submit(opts.prompt, controller.signal)) {
    switch (ev.type) {
      case 'text_delta':
        process.stdout.write(ev.text)
        break
      case 'turn_end':
        process.stdout.write('\n')
        break
      case 'tool_start':
        console.error(`→ ${ev.name} ${JSON.stringify(ev.input)}`)
        break
      case 'tool_end':
        console.error(
          `${ev.isError ? '✗' : '✓'} ${ev.name} (${ev.durationMs}ms)`,
        )
        break
      case 'error':
        console.error(`${ev.retryable ? 'Reintentando' : 'Error'}: ${ev.error}`)
        break
      case 'done':
        ok = ev.reason === 'completed'
        if (!ok) console.error(`(terminado: ${ev.reason})`)
        break
    }
  }
  if (!ok) process.exitCode = 1
}
````

### `src/core/agent.ts` (nuevo)

````ts
// El agent loop: llama al modelo, ejecuta las tools que pide y repite.
import { Channel } from './channel.ts'
import type { AgentEvent, AgentEventBody } from './events.ts'
import { ProviderError, type Provider, type StopReason } from './provider.ts'
import { errorMessage, type ToolRegistry } from './tools.ts'
import { newId, userMessage, type ContentBlock, type Message } from './types.ts'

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
}

// Lo que la UI y los subagentes necesitan de un agente. En el paso 25 lo
// implementa también el agente delegado de Claude.
export interface AgentRunner {
  run(input: string, signal: AbortSignal): AsyncIterable<AgentEvent>
  readonly messages: readonly Message[]
}

type Emit = (event: AgentEventBody) => void
type ToolUse = Extract<ContentBlock, { type: 'tool_use' }>
type ToolResultBlock = Extract<ContentBlock, { type: 'tool_result' }>

const MAX_RETRIES = 3

export class Agent implements AgentRunner {
  readonly id: string
  messages: Message[]

  constructor(private opts: AgentOptions) {
    this.id = opts.agentId ?? 'main'
    this.messages = opts.messages ?? []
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
        emit({ type: 'error', error: errorMessage(error), retryable: false })
        emit({ type: 'done', reason: 'error' })
      })
      .finally(() => channel.close())

    return channel
  }

  private async loop(input: string, signal: AbortSignal, emit: Emit) {
    this.addMessage(userMessage(input), emit)
    const maxTurns = this.opts.maxTurns ?? 50

    for (let turn = 1; turn <= maxTurns; turn++) {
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
        const results = await this.runTools(toolUses, signal, emit)
        this.addMessage({ id: newId(), role: 'user', content: results }, emit)
      }
      if (signal.aborted) return emit({ type: 'done', reason: 'aborted' })
      if (!toolUses.length) return emit({ type: 'done', reason: 'completed' })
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
            messages: this.messages,
            tools: this.opts.tools.specs(),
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
              else
                blocks.push({
                  type: 'thinking',
                  text: '',
                  providerData: event.providerData,
                })
              break
            }
            case 'tool_use':
              blocks.push({ ...event, type: 'tool_use' })
              break
            case 'usage':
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

  private async runTools(
    toolUses: ToolUse[],
    signal: AbortSignal,
    emit: Emit,
  ): Promise<ToolResultBlock[]> {
    const results: ToolResultBlock[] = []
    for (const use of toolUses) {
      if (signal.aborted) {
        results.push(cancelled(use))
        continue
      }
      emit({
        type: 'tool_start',
        toolUseId: use.id,
        name: use.name,
        input: use.input,
      })
      const started = performance.now()
      const result = await this.opts.tools.run(use.name, use.input, {
        cwd: this.opts.cwd,
        signal,
        agentId: this.id,
      })
      emit({
        type: 'tool_end',
        toolUseId: use.id,
        name: use.name,
        result: result.content,
        isError: result.isError,
        durationMs: Math.round(performance.now() - started),
      })
      results.push({
        type: 'tool_result',
        toolUseId: use.id,
        content: result.content,
        isError: result.isError,
      })
    }
    return results
  }

  private addMessage(message: Message, emit: Emit) {
    this.messages.push(message)
    emit({ type: 'message_added', message })
  }
}

function cancelled(use: ToolUse): ToolResultBlock {
  return {
    type: 'tool_result',
    toolUseId: use.id,
    content: 'Cancelado por el usuario',
    isError: true,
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

### `src/core/channel.ts` (nuevo)

````ts
// Cola asíncrona: un productor hace push() y un consumidor la recorre con for await.
// Permite que varias partes del agente (el stream, las tools en paralelo, los
// diálogos de permisos) emitan eventos a un único iterador.
export class Channel<T> implements AsyncIterable<T> {
  private queue: T[] = []
  private waiting: ((result: IteratorResult<T>) => void)[] = []
  private closed = false

  push(value: T): void {
    if (this.closed) return
    const resolve = this.waiting.shift()
    if (resolve) resolve({ value, done: false })
    else this.queue.push(value)
  }

  close(): void {
    this.closed = true
    for (const resolve of this.waiting)
      resolve({ value: undefined, done: true })
    this.waiting = []
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    while (true) {
      if (this.queue.length) {
        yield this.queue.shift()!
        continue
      }
      if (this.closed) return
      const result = await new Promise<IteratorResult<T>>((resolve) =>
        this.waiting.push(resolve),
      )
      if (result.done) return
      yield result.value
    }
  }
}
````

### `src/core/events.ts` (nuevo)

````ts
// Todo lo que pasa dentro del agente sale como un evento. La UI, el modo headless,
// las sesiones y los tests solo escuchan eventos: ninguno conoce el loop por dentro.
import type { StopReason } from './provider.ts'
import type { Message, Usage } from './types.ts'

export type AgentEventBody =
  | { type: 'turn_start'; turn: number }
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; text: string }
  | { type: 'tool_start'; toolUseId: string; name: string; input: unknown }
  | {
      type: 'tool_end'
      toolUseId: string
      name: string
      result: string
      isError: boolean
      durationMs: number
    }
  | { type: 'message_added'; message: Message } // las sesiones persisten escuchando esto
  | { type: 'usage'; usage: Usage }
  | { type: 'turn_end'; turn: number; stopReason: StopReason }
  | { type: 'error'; error: string; retryable: boolean }
  | { type: 'done'; reason: 'completed' | 'aborted' | 'max_turns' | 'error' }

// parentAgentId lo usan los subagentes (paso 23)
type EventBase = { agentId: string; parentAgentId?: string }

export type AgentEvent = EventBase & AgentEventBody
````

### `src/providers/mock.ts` (cambios)

````diff
@@ -87,12 +87,21 @@ export class MockProvider implements Provider {
   }
 }
 
-// Guion por defecto: repite lo último que dijo el usuario
+// Guion por defecto: repite lo que dice el usuario. Si escribe "echo: algo",
+// llama a la tool echo y luego comenta el resultado (sirve para ver el loop).
 function echoScript(req: StreamRequest): MockTurn {
   const last = req.messages.at(-1)
-  return {
-    text: `Hola, soy el mock. Has dicho: ${last ? messageText(last) : ''}`,
+  const result = last?.content.find((block) => block.type === 'tool_result')
+  if (result) return { text: `La tool devolvió: ${result.content}` }
+
+  const text = last ? messageText(last) : ''
+  if (text.startsWith('echo:')) {
+    return {
+      text: 'Voy a usar la tool echo.',
+      toolCalls: [{ name: 'echo', input: { text: text.slice(5).trim() } }],
+    }
   }
+  return { text: `Hola, soy el mock. Has dicho: ${text}` }
 }
 
 function chunks(text: string, size: number): string[] {
````

### `src/core/agent.test.ts` (nuevo)

````ts
import { expect, test } from 'bun:test'
import { z } from 'zod'
import { MockProvider, type MockScript } from '../providers/mock.ts'
import { echoTool } from '../tools/echo.ts'
import { Agent } from './agent.ts'
import type { AgentEvent } from './events.ts'
import { ProviderError, type Provider } from './provider.ts'
import { defineTool, ToolRegistry, type AnyTool } from './tools.ts'

function makeAgent(
  script: MockScript | Provider,
  tools: AnyTool[] = [echoTool],
) {
  const provider =
    Array.isArray(script) || typeof script === 'function'
      ? new MockProvider(script)
      : script
  return new Agent({
    provider,
    model: 'mock',
    tools: new ToolRegistry(tools),
    system: 'test',
    cwd: '.',
    maxTurns: 5,
    retryBaseMs: 0,
  })
}

async function collect(events: AsyncIterable<AgentEvent>) {
  return Array.fromAsync(events)
}

const signal = () => new AbortController().signal

test('solo texto: un turno', async () => {
  const agent = makeAgent([{ text: 'hola' }])
  const events = await collect(agent.run('hi', signal()))
  expect(events.filter((e) => e.type === 'turn_start')).toHaveLength(1)
  expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'completed' })
  expect(agent.messages.map((m) => m.role)).toEqual(['user', 'assistant'])
  expect(agent.messages[1]!.content).toEqual([{ type: 'text', text: 'hola' }])
})

test('tool_use → tool_result → texto: dos turnos', async () => {
  const agent = makeAgent([
    { text: 'uso echo', toolCalls: [{ name: 'echo', input: { text: 'x' } }] },
    { text: 'listo' },
  ])
  const events = await collect(agent.run('hi', signal()))
  expect(events.filter((e) => e.type === 'turn_start')).toHaveLength(2)
  expect(events.find((e) => e.type === 'tool_end')).toMatchObject({
    name: 'echo',
    result: 'x',
    isError: false,
  })
  expect(agent.messages.map((m) => m.role)).toEqual([
    'user',
    'assistant',
    'user',
    'assistant',
  ])
  expect(agent.messages[2]!.content[0]).toMatchObject({
    type: 'tool_result',
    content: 'x',
  })
})

test('una tool que lanza: el modelo recibe isError y el loop sigue', async () => {
  const boom = defineTool({
    name: 'boom',
    description: '',
    schema: z.object({}),
    readOnly: true,
    async execute() {
      throw new Error('fallo')
    },
  })
  const agent = makeAgent(
    [{ toolCalls: [{ name: 'boom', input: {} }] }, { text: 'vale' }],
    [boom],
  )
  const events = await collect(agent.run('hi', signal()))
  expect(agent.messages[2]!.content[0]).toMatchObject({
    type: 'tool_result',
    isError: true,
    content: 'Error: fallo',
  })
  expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'completed' })
})

test('abort a mitad del stream: para limpio', async () => {
  const controller = new AbortController()
  const agent = new Agent({
    provider: new MockProvider([{ text: 'un texto bastante largo' }], 5),
    model: 'mock',
    tools: new ToolRegistry(),
    system: '',
    cwd: '.',
  })
  const events: AgentEvent[] = []
  for await (const ev of agent.run('hi', controller.signal)) {
    events.push(ev)
    if (ev.type === 'text_delta') controller.abort()
  }
  expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'aborted' })
  // Se guarda el texto parcial
  expect(agent.messages[1]!.content[0]).toMatchObject({ type: 'text' })
})

test('abort con tool_use pendiente: se rellena su tool_result', async () => {
  const controller = new AbortController()
  const slow = defineTool({
    name: 'slow',
    description: '',
    schema: z.object({}),
    readOnly: true,
    async execute() {
      controller.abort()
      return 'tarde'
    },
  })
  const agent = makeAgent(
    [
      {
        toolCalls: [
          { name: 'slow', input: {} },
          { name: 'slow', input: {} },
        ],
      },
    ],
    [slow],
  )
  const events = await collect(agent.run('hi', controller.signal))
  expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'aborted' })
  const results = agent.messages[2]!.content
  expect(results).toHaveLength(2)
  expect(results[1]).toMatchObject({ content: 'Cancelado por el usuario' })
})

test('maxTurns alcanzado', async () => {
  const agent = makeAgent(() => ({
    toolCalls: [{ name: 'echo', input: { text: 'otra vez' } }],
  }))
  const events = await collect(agent.run('hi', signal()))
  expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'max_turns' })
})

test('reintenta errores temporales del provider', async () => {
  let calls = 0
  const flaky: Provider = {
    id: 'flaky',
    models: () => [],
    async *stream() {
      calls++
      if (calls < 3) throw new ProviderError('saturado', 'overloaded', true)
      yield { type: 'text_delta', text: 'por fin' }
      yield { type: 'done', stopReason: 'end_turn' }
    },
  }
  const events = await collect(makeAgent(flaky).run('hi', signal()))
  expect(calls).toBe(3)
  expect(events.filter((e) => e.type === 'error')).toHaveLength(2)
  expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'completed' })
})

test('un error no reintentable termina con done: error', async () => {
  const broken: Provider = {
    id: 'broken',
    models: () => [],
    async *stream() {
      throw new ProviderError('token inválido', 'auth', false)
    },
  }
  const events = await collect(makeAgent(broken).run('hi', signal()))
  expect(events.at(-2)).toMatchObject({
    type: 'error',
    error: 'token inválido',
  })
  expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'error' })
})

test('todos los eventos llevan el agentId', async () => {
  const events = await collect(makeAgent([{ text: 'x' }]).run('hi', signal()))
  expect(events.every((e) => e.agentId === 'main')).toBe(true)
})
````

## Comprueba

```bash
bun test                                  # 18 tests (9 del loop)
bun src/cli.ts -p "echo: hola loop"
# Voy a usar la tool echo.
# → echo {"text":"hola loop"}
# ✓ echo (1ms)
# La tool devolvió: hola loop
```

## Para entender (y trampas)

- **Cada `tool_use` necesita siempre su `tool_result`**, también si se cancela o falla. Si falta uno, las APIs reales responden con un 400 y la conversación queda inservible. Por eso `runTools` rellena con "Cancelado por el usuario" las que no llegan a ejecutarse.
- Si se aborta a mitad del stream, se guarda el texto parcial: el modelo sabrá hasta dónde llegó.
- La respuesta va a stdout y el progreso (tools, errores) a stderr: puedes hacer `kyubi -p "..." > respuesta.md` sin mezclar las dos cosas.

---

[← Paso 4](04-tools.md) · [Índice](../ROADMAP.md) · [Paso 6 →](06-openai.md)
