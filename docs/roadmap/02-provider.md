[← Paso 1](01-tipos.md) · [Índice](../ROADMAP.md) · [Paso 3 →](03-headless.md)

# Paso 2 — La interfaz Provider y un provider de pruebas

*Fase A — Núcleo*

**Objetivo**: poder "hablar con un modelo" sin red ni cuota.

`src/core/provider.ts` es el contrato entre el agent loop y cualquier modelo:

- `stream(req, signal)` devuelve un `AsyncIterable<ProviderEvent>`: texto que llega a trozos (`text_delta`), razonamiento (`thinking_delta` / `thinking_end`), tool calls **ya completas** (`tool_use`), consumo de tokens (`usage`) y el final (`done`).
- `ProviderError` normaliza los errores (auth, rate limit, red...) para que el loop decida si reintentar sin saber de qué provider vienen.
- `ToolSpec` vive aquí y no en `tools.ts` porque es lo que **consume el provider**: así el provider no depende de zod ni de tus tools.

`src/providers/mock.ts` es un provider falso que sigue un guion. Lo usarán casi todos los tests y te permite probar el harness entero sin gastar nada. Guarda todas las peticiones en `requests`, así los tests pueden comprobar qué se le envió al "modelo".

## Instala

No hay dependencias nuevas en este paso.

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `src/core/provider.ts` (nuevo)

````ts
// Contrato entre el agent loop y cualquier modelo. Cada provider traduce su API
// a estos tipos; el loop nunca ve el formato concreto de OpenAI o Anthropic.
import type { Message, ProviderData, Usage } from './types.ts'

export type ModelInfo = {
  id: string // el id que espera la API
  name: string // para mostrar en la UI
  contextWindow: number // lo usan usage (paso 7) y compaction (paso 19)
  maxOutputTokens: number
  supportsThinking?: boolean
}

// Lo que el provider recibe de cada tool: el schema ya convertido a JSON Schema
export type ToolSpec = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export type StopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'aborted'

export type StreamRequest = {
  model: string
  system: string
  messages: Message[]
  tools: ToolSpec[]
  maxOutputTokens?: number
  sessionId?: string // para la caché de prompts (paso 7)
}

export type ProviderEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; text: string }
  | { type: 'thinking_end'; providerData?: ProviderData } // cierra el bloque thinking
  | { type: 'tool_use'; id: string; name: string; input: unknown } // ya completo
  | { type: 'usage'; usage: Usage }
  | { type: 'done'; stopReason: StopReason }

export interface Provider {
  id: string
  models(): ModelInfo[]
  stream(req: StreamRequest, signal: AbortSignal): AsyncIterable<ProviderEvent>
}

// Errores normalizados: el loop decide si reintentar sin conocer el provider
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly kind:
      'auth' | 'rate_limit' | 'overloaded' | 'bad_request' | 'network',
    readonly retryable: boolean,
  ) {
    super(message)
    this.name = 'ProviderError'
  }
}

// Busca un modelo por id; si no existe, devuelve uno genérico para no romper
export function findModel(provider: Provider, id: string): ModelInfo {
  return (
    provider.models().find((model) => model.id === id) ?? {
      id,
      name: id,
      contextWindow: 128_000,
      maxOutputTokens: 16_000,
    }
  )
}
````

### `src/providers/mock.ts` (nuevo)

````ts
// Provider falso para tests y para desarrollar sin red ni cuota.
// Recibe un guion: una lista de turnos, o una función que decide qué responder.
import type {
  ModelInfo,
  Provider,
  ProviderEvent,
  StreamRequest,
} from '../core/provider.ts'
import { messageText } from '../core/types.ts'

export type MockTurn = {
  thinking?: string
  text?: string
  toolCalls?: { name: string; input: unknown }[]
}

export type MockScript =
  MockTurn[] | ((req: StreamRequest, turn: number) => MockTurn)

export class MockProvider implements Provider {
  readonly id = 'mock'
  private turn = 0
  // Todas las peticiones recibidas: los tests las inspeccionan
  readonly requests: StreamRequest[] = []

  constructor(
    private script: MockScript = echoScript,
    private delayMs = 0,
  ) {}

  models(): ModelInfo[] {
    return [
      {
        id: 'mock',
        name: 'Mock',
        contextWindow: 100_000,
        maxOutputTokens: 4_000,
      },
    ]
  }

  async *stream(
    req: StreamRequest,
    signal: AbortSignal,
  ): AsyncIterable<ProviderEvent> {
    this.requests.push(structuredClone(req))
    const turn = this.nextTurn(req)

    if (turn.thinking) {
      yield { type: 'thinking_delta', text: turn.thinking }
      yield { type: 'thinking_end' }
    }
    // El texto se emite en trozos para simular el streaming de tokens
    for (const chunk of chunks(turn.text ?? '', 4)) {
      if (this.delayMs) await Bun.sleep(this.delayMs)
      signal.throwIfAborted()
      yield { type: 'text_delta', text: chunk }
    }
    const toolCalls = turn.toolCalls ?? []
    for (const [i, call] of toolCalls.entries()) {
      yield {
        type: 'tool_use',
        id: `mock_tool_${this.turn}_${i}`,
        name: call.name,
        input: call.input,
      }
    }
    yield {
      type: 'usage',
      usage: {
        inputTokens: JSON.stringify(req.messages).length,
        outputTokens: (turn.text ?? '').length,
      },
    }
    yield {
      type: 'done',
      stopReason: toolCalls.length ? 'tool_use' : 'end_turn',
    }
  }

  private nextTurn(req: StreamRequest): MockTurn {
    const turn = this.turn++
    if (typeof this.script === 'function') return this.script(req, turn)
    return (
      this.script[turn] ?? { text: '(mock: no hay más turnos en el guion)' }
    )
  }
}

// Guion por defecto: repite lo último que dijo el usuario
function echoScript(req: StreamRequest): MockTurn {
  const last = req.messages.at(-1)
  return {
    text: `Hola, soy el mock. Has dicho: ${last ? messageText(last) : ''}`,
  }
}

function chunks(text: string, size: number): string[] {
  const out: string[] = []
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size))
  return out
}
````

### `src/providers/mock.test.ts` (nuevo)

````ts
import { expect, test } from 'bun:test'
import { userMessage } from '../core/types.ts'
import { MockProvider } from './mock.ts'

const req = (text: string) => ({
  model: 'mock',
  system: '',
  messages: [userMessage(text)],
  tools: [],
})

test('el mock emite el texto en streaming', async () => {
  const provider = new MockProvider([{ text: 'hola mundo' }])
  let text = ''
  const types: string[] = []
  for await (const ev of provider.stream(
    req('hi'),
    new AbortController().signal,
  )) {
    types.push(ev.type)
    if (ev.type === 'text_delta') text += ev.text
  }
  expect(text).toBe('hola mundo')
  expect(types.filter((t) => t === 'text_delta').length).toBeGreaterThan(1)
  expect(types.at(-1)).toBe('done')
})

test('el mock emite tool_use ya parseado', async () => {
  const provider = new MockProvider([
    { toolCalls: [{ name: 'echo', input: { text: 'x' } }] },
  ])
  const events = await Array.fromAsync(
    provider.stream(req('hi'), new AbortController().signal),
  )
  expect(events).toContainEqual({
    type: 'tool_use',
    id: 'mock_tool_1_0',
    name: 'echo',
    input: { text: 'x' },
  })
  expect(events.at(-1)).toEqual({ type: 'done', stopReason: 'tool_use' })
})

test('el guion por defecto repite lo que dice el usuario', async () => {
  const provider = new MockProvider()
  let text = ''
  for await (const ev of provider.stream(
    req('ping'),
    new AbortController().signal,
  )) {
    if (ev.type === 'text_delta') text += ev.text
  }
  expect(text).toBe('Hola, soy el mock. Has dicho: ping')
})
````

## Comprueba

```bash
bun test           # 3 tests del mock
bun check
```

## Para entender (y trampas)

- El provider emite el `tool_use` ya parseado. Acumular los trozos de JSON de los argumentos es problema del provider, no del loop.
- `AbortSignal` es el mecanismo estándar para cancelar: el usuario pulsa Esc, se aborta el signal y todo lo que lo escucha (el `fetch` del provider, los comandos de bash...) se detiene.

---

[← Paso 1](01-tipos.md) · [Índice](../ROADMAP.md) · [Paso 3 →](03-headless.md)
