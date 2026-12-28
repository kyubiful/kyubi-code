[← Paso 10](10-permisos.md) · [Índice](../ROADMAP.md) · [Paso 12 →](12-contexto.md)

# Paso 11 — Tools en paralelo, cola de diálogos y mensajes en cola

*Fase C — Agente útil*

**Objetivo**: velocidad y control.

- **Paralelo**: las tools de solo lectura seguidas se ejecutan a la vez (`Promise.all`); las que escriben, una a una y en orden (dos edits al mismo archivo a la vez se pisarían). Los resultados mantienen el orden de las llamadas.
- **Un diálogo a la vez**: si tres tools en paralelo necesitan permiso, no pueden abrirse tres diálogos. `core/mutex.ts` serializa las peticiones. Además la decisión se evalúa **dentro** del mutex: si mientras esperaba el usuario respondió "permitir siempre" a una petición igual, ya no hace falta preguntar.
- **Mensajes en cola**: `agent.enqueue(texto)` guarda lo que el usuario escribe mientras el agente trabaja. Se entrega junto a los resultados de las tools o, si el turno no tenía tools, como un mensaje nuevo que provoca otro turno.
- **Abort robusto**: `askUser` resuelve los diálogos pendientes al cancelar, las tools no empezadas reciben su `tool_result` de cancelación y la conversación queda válida para seguir.

## Instala

No hay dependencias nuevas en este paso.

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `src/core/agent.ts` (archivo completo)

````ts
// El agent loop: llama al modelo, ejecuta las tools que pide y repite.
import { Channel } from './channel.ts'
import type { AgentEvent, AgentEventBody } from './events.ts'
import { Mutex } from './mutex.ts'
import type { PermissionAnswer, Permissions } from './permissions.ts'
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
  sessionId?: string // se pasa al provider para la caché de prompts
  permissions?: Permissions // sin permisos (tests), todo se permite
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
  // Mensajes que el usuario escribe mientras el agente trabaja
  private queued: string[] = []
  // Un solo diálogo con el usuario a la vez
  private dialogs = new Mutex()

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

  // Añade un mensaje del usuario que se entregará al modelo al final del turno actual
  enqueue(text: string): void {
    this.queued.push(text)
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
        const results: ContentBlock[] = await this.runTools(
          toolUses,
          signal,
          emit,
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
            messages: this.messages,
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
    emit: Emit,
  ): Promise<ToolResultBlock[]> {
    const results: ToolResultBlock[] = []
    let batch: ToolUse[] = []
    const flush = async () => {
      results.push(
        ...(await Promise.all(
          batch.map((use) => this.runTool(use, signal, emit)),
        )),
      )
      batch = []
    }
    for (const use of toolUses) {
      if (this.opts.tools.get(use.name)?.readOnly) {
        batch.push(use)
      } else {
        await flush()
        results.push(await this.runTool(use, signal, emit))
      }
    }
    await flush()
    return results
  }

  private async runTool(
    use: ToolUse,
    signal: AbortSignal,
    emit: Emit,
  ): Promise<ToolResultBlock> {
    if (signal.aborted) return cancelled(use)
    emit({
      type: 'tool_start',
      toolUseId: use.id,
      name: use.name,
      input: use.input,
    })
    const started = performance.now()

    const denied = await this.checkPermission(use, signal, emit)
    const result = denied
      ? { content: denied, isError: true }
      : await this.opts.tools.run(use.name, use.input, {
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
    return {
      type: 'tool_result',
      toolUseId: use.id,
      content: result.content,
      isError: result.isError,
    }
  }

  // Devuelve null si se puede ejecutar, o el mensaje para el modelo si no
  private async checkPermission(
    use: ToolUse,
    signal: AbortSignal,
    emit: Emit,
  ): Promise<string | null> {
    const permissions = this.opts.permissions
    const tool = this.opts.tools.get(use.name)
    // Sin permisos configurados (tests) o tool inexistente: el registry se encarga
    if (!permissions || !tool) return null
    // Con un input inválido no hay nada que ejecutar: el registry dará el error
    const parsed = tool.schema.safeParse(use.input)
    if (!parsed.success) return null

    const target = tool.permissionTarget?.(parsed.data)
    // Se evalúa dentro del mutex: si mientras esperábamos el usuario respondió
    // "permitir siempre" a una petición igual, ya no hace falta preguntar
    return this.dialogs.run(async () => {
      const decision = permissions.evaluate(tool, target)
      if (decision === 'allow') return null
      if (decision === 'deny' || !permissions.interactive) {
        return permissions.denialMessage(tool, false)
      }
      const answer = await this.askUser<PermissionAnswer>(
        signal,
        'deny',
        (respond) =>
          emit({
            type: 'permission_request',
            request: {
              requestId: newId(),
              toolName: use.name,
              input: use.input,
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

  // Emite una petición a la UI y espera a que llame a respond().
  // Si el usuario cancela el turno mientras tanto, se responde `onAbort`.
  private async askUser<T>(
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

  private takeQueued(): string[] {
    const queued = this.queued
    this.queued = []
    return queued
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

### `src/core/mutex.ts` (nuevo)

````ts
// Garantiza que solo una tarea a la vez ejecuta una sección. Lo usamos para que
// nunca haya dos diálogos (permisos, preguntas) abiertos al mismo tiempo, aunque
// varias tools se ejecuten en paralelo.
export class Mutex {
  private last: Promise<unknown> = Promise.resolve()

  run<T>(task: () => Promise<T>): Promise<T> {
    // Cada tarea espera a que termine la anterior (haya ido bien o mal)
    const result = this.last.then(task, task)
    this.last = result.catch(() => {})
    return result
  }
}
````

### `src/core/agent.test.ts` (cambios)

````diff
@@ -113,7 +113,7 @@ test('abort con tool_use pendiente: se rellena su tool_result', async () => {
     name: 'slow',
     description: '',
     schema: z.object({}),
-    readOnly: true,
+    readOnly: false, // en serie: la segunda no llega a empezar
     async execute() {
       controller.abort()
       return 'tarde'
````

### `src/core/parallel.test.ts` (nuevo)

````ts
import { expect, test } from 'bun:test'
import { z } from 'zod'
import { MockProvider } from '../providers/mock.ts'
import { Agent } from './agent.ts'
import type { AgentEvent } from './events.ts'
import { Permissions } from './permissions.ts'
import { defineTool, ToolRegistry, type AnyTool } from './tools.ts'

const slowRead = defineTool({
  name: 'slow_read',
  description: '',
  schema: z.object({ id: z.number() }),
  readOnly: true,
  async execute({ id }, ctx) {
    await Bun.sleep(100)
    return ctx.signal.aborted ? 'cancelado' : `leído ${id}`
  },
})
const write = defineTool({
  name: 'write',
  description: '',
  schema: z.object({ id: z.number() }),
  readOnly: false,
  permissionTarget: (i) => String(i.id),
  async execute({ id }) {
    return `escrito ${id}`
  },
})

function agent(
  script: ConstructorParameters<typeof MockProvider>[0],
  tools: AnyTool[],
  permissions?: Permissions,
) {
  return new Agent({
    provider: new MockProvider(script),
    model: 'mock',
    tools: new ToolRegistry(tools),
    system: '',
    cwd: '.',
    permissions,
  })
}

test('3 tools de solo lectura en paralelo tardan como una', async () => {
  const a = agent(
    [
      {
        toolCalls: [1, 2, 3].map((id) => ({
          name: 'slow_read',
          input: { id },
        })),
      },
      { text: 'ok' },
    ],
    [slowRead],
  )
  const started = performance.now()
  await Array.fromAsync(a.run('hi', new AbortController().signal))
  expect(performance.now() - started).toBeLessThan(250)
  // Los resultados mantienen el orden de las llamadas
  expect(
    a.messages[2]!.content.map((b) => b.type === 'tool_result' && b.content),
  ).toEqual(['leído 1', 'leído 2', 'leído 3'])
})

test('nunca hay dos peticiones de permiso abiertas a la vez', async () => {
  const a = agent(
    [
      { toolCalls: [1, 2].map((id) => ({ name: 'write', input: { id } })) },
      { text: 'ok' },
    ],
    [write],
    new Permissions({ mode: 'default', allow: [], ask: [], deny: [] }),
  )
  let open = 0
  let maxOpen = 0
  for await (const ev of a.run('hi', new AbortController().signal)) {
    if (ev.type === 'permission_request') {
      open++
      maxOpen = Math.max(maxOpen, open)
      setTimeout(() => {
        open--
        ev.request.respond('allow_once')
      }, 20)
    }
  }
  expect(maxOpen).toBe(1)
})

test('el abort a mitad deja la conversación válida para continuar', async () => {
  const controller = new AbortController()
  const a = agent(
    [
      { toolCalls: [1, 2].map((id) => ({ name: 'slow_read', input: { id } })) },
      { text: 'seguimos' },
    ],
    [slowRead],
  )
  setTimeout(() => controller.abort(), 30)
  const events = await Array.fromAsync(a.run('hi', controller.signal))
  expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'aborted' })
  // Cada tool_use tiene su tool_result
  const uses = a.messages[1]!.content.filter((b) => b.type === 'tool_use').map(
    (b) => b.id,
  )
  const results = a.messages[2]!.content.filter(
    (b) => b.type === 'tool_result',
  ).map((b) => b.toolUseId)
  expect(results).toEqual(uses)
  // Y se puede seguir hablando
  const next = await Array.fromAsync(
    a.run('continúa', new AbortController().signal),
  )
  expect(next.at(-1)).toMatchObject({ type: 'done', reason: 'completed' })
})

test('un mensaje en cola se entrega al final del turno', async () => {
  const provider = new MockProvider([
    { toolCalls: [{ name: 'slow_read', input: { id: 1 } }] },
    { text: 'visto' },
  ])
  const a = new Agent({
    provider,
    model: 'mock',
    tools: new ToolRegistry([slowRead]),
    system: '',
    cwd: '.',
  })
  const events: AgentEvent[] = []
  for await (const ev of a.run('hi', new AbortController().signal)) {
    events.push(ev)
    if (ev.type === 'tool_start') a.enqueue('y además esto')
  }
  expect(a.messages[2]!.content.at(-1)).toEqual({
    type: 'text',
    text: 'y además esto',
  })
})

test('un mensaje en cola sin tools provoca otro turno', async () => {
  const provider = new MockProvider(
    [{ text: 'primera respuesta' }, { text: 'segunda' }],
    5,
  )
  const a = new Agent({
    provider,
    model: 'mock',
    tools: new ToolRegistry(),
    system: '',
    cwd: '.',
  })
  let queued = false
  for await (const ev of a.run('hi', new AbortController().signal)) {
    if (ev.type === 'text_delta' && !queued) {
      queued = true
      a.enqueue('otra cosa')
    }
  }
  expect(a.messages.map((m) => m.role)).toEqual([
    'user',
    'assistant',
    'user',
    'assistant',
  ])
  expect(provider.requests).toHaveLength(2)
})
````

## Comprueba

```bash
bun test            # 56 tests: "3 tools de solo lectura en paralelo tardan como una", etc.
```

---

[← Paso 10](10-permisos.md) · [Índice](../ROADMAP.md) · [Paso 12 →](12-contexto.md)
