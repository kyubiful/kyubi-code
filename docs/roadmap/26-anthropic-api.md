[← Paso 25](25-claude-sdk.md) · [Índice](../ROADMAP.md) · [Paso 27 →](27-copilot.md)

# Paso 26 — Claude con API key (Messages API)

*Fase G — Más providers*

**Objetivo**: Claude con **tu** loop, para comparar formatos y tener todas las features (rewind, compaction, subagentes) con Claude.

Este provider usa el SDK oficial `@anthropic-ai/sdk` y, como siempre, traduce en su carpeta (`providers/anthropic/`):

- **Mensajes**: el formato interno se parece mucho al de Anthropic, así que `toAnthropicMessages` casi solo renombra campos. Compáralo con el de OpenAI.
- **Stream** (`AnthropicStreamMapper`): cada bloque de contenido llega como `content_block_start` → deltas → `content_block_stop`. Se acumula por índice de bloque:
  - `text_delta` y `thinking_delta` se reenvían en el momento;
  - `signature_delta` acumula la firma del thinking, que al cerrarse el bloque se guarda en `providerData` para reenviarla tal cual en el siguiente turno;
  - `input_json_delta` acumula el JSON de cada tool, que se parsea al cerrarse el bloque.
  - `message_delta` trae el `stop_reason`. Con `max_tokens` (el input de una tool puede estar cortado) o `refusal`, las tools de ese turno no se ejecutan.
- **Petición**: thinking adaptativo (`{ type: 'adaptive', display: 'summarized' }`, para poder mostrar el razonamiento), `effort: 'high'`, caché automática (`cache_control` en la petición: cada turno reutiliza el anterior) y `eager_input_streaming` en las tools (nuestro `ToolRegistry` ya valida el input con zod).
- **Fallback del servidor**: si el modelo rechaza una petición, la API la repite con otro modelo adecuado en la misma llamada (`fallbacks: 'default'`, beta `server-side-fallback-2026-07-01`). Haiku no lo admite. Si no lo quieres, quita esos dos campos en `providers/anthropic/index.ts`.
- **Errores**: las clases tipadas del SDK (`RateLimitError`, `AuthenticationError`...) se traducen a `ProviderError`. `maxRetries: 0` porque los reintentos ya los hace nuestro loop.
- **Credenciales**: `kyubi login anthropic` guarda una API key en `~/.kyubi/auth.json`. Sin ella, el SDK usa `ANTHROPIC_API_KEY` o un perfil de `ant auth login`.

## Instala

````bash
bun add @anthropic-ai/sdk
````

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `src/providers/index.ts` (archivo completo)

````ts
// Registro de providers: el resto del código pide un provider por su id.
import type { Provider } from '../core/provider.ts'
import { AnthropicProvider } from './anthropic/index.ts'
import { ClaudeSdkProvider } from './claude-sdk.ts'
import { MockProvider } from './mock.ts'
import { OpenAIProvider } from './openai/index.ts'

export const providerIds = ['mock', 'openai', 'claude', 'anthropic'] as const

export function createProvider(id: string): Provider {
  switch (id) {
    case 'mock':
      return new MockProvider(undefined, 20)
    case 'openai':
      return new OpenAIProvider()
    case 'claude':
      return new ClaudeSdkProvider()
    case 'anthropic':
      return new AnthropicProvider()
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
    case 'anthropic': {
      const { login } = await import('./anthropic/index.ts')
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

### `src/providers/anthropic/convert.ts` (nuevo)

````ts
// Traducción entre el formato interno y la Messages API de Anthropic.
// Compárala con providers/openai/convert.ts: el formato interno se parece mucho a
// este, así que aquí casi todo es renombrar campos.
import type Anthropic from '@anthropic-ai/sdk'
import type {
  ProviderEvent,
  StopReason,
  ToolSpec,
} from '../../core/provider.ts'
import type { Message, Usage } from '../../core/types.ts'

export const PROVIDER_DATA_KEY = 'anthropic'

type MessageParam = Anthropic.Beta.BetaMessageParam
type BlockParam = Anthropic.Beta.BetaContentBlockParam
type StreamEvent = Anthropic.Beta.BetaRawMessageStreamEvent

// --- Mensajes internos → API -----------------------------------------------------

export function toAnthropicMessages(messages: Message[]): MessageParam[] {
  const result: MessageParam[] = []
  for (const message of messages) {
    const content: BlockParam[] = []
    for (const block of message.content) {
      switch (block.type) {
        case 'text':
          if (block.text) content.push({ type: 'text', text: block.text }) // la API rechaza textos vacíos
          break
        case 'thinking':
          // El bloque se reenvía tal cual, con su firma. Los de otros providers no sirven.
          if (block.providerData?.provider === PROVIDER_DATA_KEY) {
            content.push(block.providerData.data as BlockParam)
          }
          break
        case 'tool_use':
          content.push({
            type: 'tool_use',
            id: block.id,
            name: block.name,
            input: block.input,
          })
          break
        case 'tool_result':
          content.push({
            type: 'tool_result',
            tool_use_id: block.toolUseId,
            content: block.content,
            is_error: block.isError,
          })
          break
      }
    }
    if (content.length) result.push({ role: message.role, content })
  }
  return result
}

export function toAnthropicTools(tools: ToolSpec[]): Anthropic.Beta.BetaTool[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema as Anthropic.Beta.BetaTool.InputSchema,
    // El input de la tool llega en streaming según se genera. Sin validar: de eso
    // ya se encarga nuestro ToolRegistry con el schema de zod.
    eager_input_streaming: true,
  }))
}

// --- Eventos SSE → ProviderEvent ----------------------------------------------------

// Cada bloque de contenido llega como start → deltas → stop. Acumulamos lo
// necesario por índice de bloque y lo emitimos al cerrarse.
type OpenBlock =
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'redacted_thinking'; data: string }
  | { type: 'tool_use'; id: string; name: string; json: string }
  | { type: 'other' }

export class AnthropicStreamMapper {
  private blocks = new Map<number, OpenBlock>()
  private toolUses: ProviderEvent[] = []
  private usage: Usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 }

  map(event: StreamEvent): ProviderEvent[] {
    switch (event.type) {
      case 'message_start': {
        const u = event.message.usage
        const cached = u.cache_read_input_tokens ?? 0
        // input_tokens es solo la parte no cacheada: para el contexto se suma todo
        this.usage = {
          inputTokens:
            u.input_tokens + cached + (u.cache_creation_input_tokens ?? 0),
          outputTokens: u.output_tokens,
          cachedTokens: cached,
        }
        return []
      }

      case 'content_block_start': {
        const block = event.content_block
        if (block.type === 'thinking') {
          this.blocks.set(event.index, {
            type: 'thinking',
            thinking: '',
            signature: '',
          })
        } else if (block.type === 'redacted_thinking') {
          this.blocks.set(event.index, {
            type: 'redacted_thinking',
            data: block.data,
          })
        } else if (block.type === 'tool_use') {
          this.blocks.set(event.index, {
            type: 'tool_use',
            id: block.id,
            name: block.name,
            json: '',
          })
        } else {
          this.blocks.set(event.index, { type: 'other' })
        }
        return []
      }

      case 'content_block_delta': {
        const open = this.blocks.get(event.index)
        const delta = event.delta
        if (delta.type === 'text_delta')
          return [{ type: 'text_delta', text: delta.text }]
        if (delta.type === 'thinking_delta' && open?.type === 'thinking') {
          open.thinking += delta.thinking
          return [{ type: 'thinking_delta', text: delta.thinking }]
        }
        if (delta.type === 'signature_delta' && open?.type === 'thinking')
          open.signature += delta.signature
        if (delta.type === 'input_json_delta' && open?.type === 'tool_use')
          open.json += delta.partial_json
        return []
      }

      case 'content_block_stop': {
        const open = this.blocks.get(event.index)
        this.blocks.delete(event.index)
        if (open?.type === 'thinking') {
          const data = {
            type: 'thinking',
            thinking: open.thinking,
            signature: open.signature,
          }
          return [
            {
              type: 'thinking_end',
              providerData: { provider: PROVIDER_DATA_KEY, data },
            },
          ]
        }
        if (open?.type === 'redacted_thinking') {
          const data = { type: 'redacted_thinking', data: open.data }
          return [
            { type: 'thinking_delta', text: '' },
            {
              type: 'thinking_end',
              providerData: { provider: PROVIDER_DATA_KEY, data },
            },
          ]
        }
        if (open?.type === 'tool_use') {
          // Se guardan hasta saber el stop_reason: un input cortado no se ejecuta
          this.toolUses.push({
            type: 'tool_use',
            id: open.id,
            name: open.name,
            input: parseInput(open.json),
          })
        }
        return []
      }

      case 'message_delta': {
        this.usage.outputTokens = event.usage.output_tokens
        const reason = event.delta.stop_reason
        const events: ProviderEvent[] = []
        if (reason === 'max_tokens' || reason === 'refusal') {
          // Con max_tokens el input de una tool puede estar incompleto; con refusal,
          // el modelo ha rechazado seguir. En ambos casos no se ejecuta ninguna tool.
          this.toolUses = []
          if (reason === 'refusal') {
            events.push({
              type: 'text_delta',
              text: '\n\n[Claude ha rechazado continuar con esta petición]',
            })
          }
        }
        events.push(...this.toolUses, {
          type: 'usage',
          usage: { ...this.usage },
        })
        const stopReason: StopReason =
          reason === 'max_tokens'
            ? 'max_tokens'
            : this.toolUses.length
              ? 'tool_use'
              : 'end_turn'
        events.push({ type: 'done', stopReason })
        return events
      }

      default:
        return []
    }
  }
}

// El JSON acumulado puede estar mal formado: se pasa tal cual y la validación de la
// tool devolverá un error legible al modelo
function parseInput(json: string): unknown {
  try {
    return JSON.parse(json || '{}')
  } catch {
    return json
  }
}
````

### `src/providers/anthropic/index.ts` (nuevo)

````ts
// Claude con API key (Messages API), usando NUESTRO agent loop.
// Necesita ANTHROPIC_API_KEY, `kyubi login anthropic`, o un perfil de `ant auth login`.
import Anthropic from '@anthropic-ai/sdk'
import { createInterface } from 'node:readline/promises'
import { getCredential, setCredential } from '../../core/auth-store.ts'
import {
  ProviderError,
  type ModelInfo,
  type Provider,
  type ProviderEvent,
  type StreamRequest,
} from '../../core/provider.ts'
import {
  AnthropicStreamMapper,
  toAnthropicMessages,
  toAnthropicTools,
} from './convert.ts'

export const AUTH_KEY = 'anthropic'

const MODELS: ModelInfo[] = [
  {
    id: 'claude-opus-5-5',
    name: 'Claude Opus 5.5',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
  },
  {
    id: 'claude-sonnet-5-5',
    name: 'Claude Sonnet 5.5',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
  },
  {
    id: 'claude-haiku-5-5',
    name: 'Claude Haiku 5.5',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
  },
]

export class AnthropicProvider implements Provider {
  readonly id = 'anthropic'
  private client: Anthropic | undefined

  models(): ModelInfo[] {
    return MODELS
  }

  async *stream(
    req: StreamRequest,
    signal: AbortSignal,
  ): AsyncIterable<ProviderEvent> {
    const client = await this.getClient()
    // Fallback del lado del servidor: si el modelo rechaza la petición, la API la
    // repite con otro modelo adecuado en la misma llamada. Haiku no lo admite.
    const fallback = req.model.includes('haiku')
      ? {}
      : {
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default' as const,
        }

    const mapper = new AnthropicStreamMapper()
    try {
      const stream = client.beta.messages.stream(
        {
          ...fallback,
          model: req.model,
          max_tokens: req.maxOutputTokens ?? 64_000,
          system: req.system,
          messages: toAnthropicMessages(req.messages),
          tools: toAnthropicTools(req.tools),
          // Razonamiento adaptativo; "summarized" para poder mostrarlo en la UI
          thinking: { type: 'adaptive', display: 'summarized' },
          output_config: { effort: 'high' },
          // Caché automática: marca el último bloque, así cada turno reutiliza el anterior
          cache_control: { type: 'ephemeral' },
        },
        { signal },
      )
      for await (const event of stream) yield* mapper.map(event)
    } catch (error) {
      if (signal.aborted) throw error
      throw toProviderError(error)
    }
  }

  private async getClient(): Promise<Anthropic> {
    if (this.client) return this.client
    const credential = await getCredential(AUTH_KEY)
    // Los reintentos los hace nuestro agent loop (maxRetries: 0 para no duplicarlos).
    // Sin key guardada, el SDK busca ANTHROPIC_API_KEY o un perfil de `ant auth login`.
    this.client = new Anthropic({
      maxRetries: 0,
      ...(credential?.type === 'api' ? { apiKey: credential.key } : {}),
    })
    return this.client
  }
}

// Errores tipados del SDK → nuestro ProviderError (del más concreto al más general)
function toProviderError(error: unknown): ProviderError {
  if (
    error instanceof Anthropic.AuthenticationError ||
    error instanceof Anthropic.PermissionDeniedError
  ) {
    return new ProviderError(
      `Anthropic: ${error.message}. Prueba: kyubi login anthropic`,
      'auth',
      false,
    )
  }
  if (error instanceof Anthropic.RateLimitError)
    return new ProviderError(error.message, 'rate_limit', true)
  if (error instanceof Anthropic.BadRequestError)
    return new ProviderError(error.message, 'bad_request', false)
  if (error instanceof Anthropic.APIConnectionError)
    return new ProviderError(error.message, 'network', true)
  if (error instanceof Anthropic.APIError && (error.status ?? 0) >= 500) {
    return new ProviderError(error.message, 'overloaded', true) // 500, 529 overloaded...
  }
  if (error instanceof Anthropic.APIError)
    return new ProviderError(error.message, 'bad_request', false)
  // Sin credenciales, el constructor del SDK lanza un error normal
  return new ProviderError(
    String(error instanceof Error ? error.message : error),
    'auth',
    false,
  )
}

// `kyubi login anthropic`: guarda la API key en ~/.kyubi/auth.json
export async function login(
  print: (text: string) => void = console.log,
): Promise<void> {
  print('Crea una API key en https://platform.claude.com/settings/keys')
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  const key = (await rl.question('API key: ')).trim()
  rl.close()
  if (!key) throw new Error('No se ha introducido ninguna key')
  await setCredential(AUTH_KEY, { type: 'api', key })
}
````

### `src/providers/anthropic/anthropic.test.ts` (nuevo)

````ts
import { afterAll, expect, test } from 'bun:test'
import { Agent } from '../../core/agent.ts'
import { ToolRegistry } from '../../core/tools.ts'
import type { Message } from '../../core/types.ts'
import { echoTool } from '../../tools/echo.ts'
import { toAnthropicMessages } from './convert.ts'
import { AnthropicProvider } from './index.ts'

// Servidor que imita la Messages API: primero pide la tool echo, luego contesta
const requests: Record<string, unknown>[] = []
const sse = (events: object[]) =>
  events
    .map(
      (e) =>
        `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`,
    )
    .join('')
const start = (id: string) => ({
  type: 'message_start',
  message: {
    id,
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    content: [],
    stop_reason: null,
    usage: {
      input_tokens: 10,
      output_tokens: 1,
      cache_read_input_tokens: 90,
      cache_creation_input_tokens: 0,
    },
  },
})
const firstTurn = sse([
  start('msg_1'),
  {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'thinking', thinking: '', signature: '' },
  },
  {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'thinking_delta', thinking: 'Uso echo.' },
  },
  {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'signature_delta', signature: 'firma123' },
  },
  { type: 'content_block_stop', index: 0 },
  {
    type: 'content_block_start',
    index: 1,
    content_block: { type: 'tool_use', id: 'toolu_1', name: 'echo', input: {} },
  },
  {
    type: 'content_block_delta',
    index: 1,
    delta: { type: 'input_json_delta', partial_json: '{"text":' },
  },
  {
    type: 'content_block_delta',
    index: 1,
    delta: { type: 'input_json_delta', partial_json: '"hola"}' },
  },
  { type: 'content_block_stop', index: 1 },
  {
    type: 'message_delta',
    delta: { stop_reason: 'tool_use', stop_sequence: null },
    usage: { output_tokens: 20 },
  },
  { type: 'message_stop' },
])
const secondTurn = sse([
  start('msg_2'),
  {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'text', text: '' },
  },
  {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: 'Dijo: hola' },
  },
  { type: 'content_block_stop', index: 0 },
  {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: 5 },
  },
  { type: 'message_stop' },
])
const server = Bun.serve({
  port: 0,
  routes: {
    '/v1/messages': async (req) => {
      requests.push((await req.json()) as Record<string, unknown>)
      const body = requests.length === 1 ? firstTurn : secondTurn
      return new Response(body, {
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  },
})
afterAll(() => server.stop())

test('el agent loop funciona con la Messages API (servidor simulado)', async () => {
  process.env.ANTHROPIC_BASE_URL = server.url.origin
  process.env.ANTHROPIC_API_KEY = 'test-key'
  const agent = new Agent({
    provider: new AnthropicProvider(),
    model: 'claude-opus-5-5',
    tools: new ToolRegistry([echoTool]),
    system: 'sistema',
    cwd: '.',
  })
  const events = await Array.fromAsync(
    agent.run('di hola', new AbortController().signal),
  )
  expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'completed' })
  expect(agent.messages[1]!.content).toEqual([
    {
      type: 'thinking',
      text: 'Uso echo.',
      providerData: {
        provider: 'anthropic',
        data: {
          type: 'thinking',
          thinking: 'Uso echo.',
          signature: 'firma123',
        },
      },
    },
    { type: 'tool_use', id: 'toolu_1', name: 'echo', input: { text: 'hola' } },
  ])
  expect(agent.messages.at(-1)!.content).toEqual([
    { type: 'text', text: 'Dijo: hola' },
  ])
  expect(events.find((e) => e.type === 'usage')).toMatchObject({
    usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 90 },
  })

  // La segunda petición reenvía el thinking con su firma y el tool_result
  const second = requests[1] as {
    messages: unknown[]
    thinking: unknown
    cache_control: unknown
    tools: { eager_input_streaming: boolean }[]
  }
  expect(second.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
  expect(second.cache_control).toEqual({ type: 'ephemeral' })
  expect(second.tools[0]!.eager_input_streaming).toBe(true)
  expect(second.messages).toEqual([
    { role: 'user', content: [{ type: 'text', text: 'di hola' }] },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'Uso echo.', signature: 'firma123' },
        {
          type: 'tool_use',
          id: 'toolu_1',
          name: 'echo',
          input: { text: 'hola' },
        },
      ],
    },
    {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_1',
          content: 'hola',
          is_error: false,
        },
      ],
    },
  ])
  delete process.env.ANTHROPIC_BASE_URL
  delete process.env.ANTHROPIC_API_KEY
})

test('descarta el thinking de otros providers y los textos vacíos', () => {
  const messages: Message[] = [
    { id: '1', role: 'user', content: [{ type: 'text', text: 'hola' }] },
    {
      id: '2',
      role: 'assistant',
      content: [
        {
          type: 'thinking',
          text: 'x',
          providerData: { provider: 'openai', data: {} },
        },
        { type: 'text', text: '' },
        { type: 'text', text: 'respuesta' },
      ],
    },
  ]
  expect(toAnthropicMessages(messages)).toEqual([
    { role: 'user', content: [{ type: 'text', text: 'hola' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'respuesta' }] },
  ])
})
````

## Comprueba

```bash
bun test                       # 193 tests: el loop completo contra un servidor que simula la Messages API
bun src/cli.ts login anthropic
bun src/cli.ts -p "lee package.json y resume el proyecto" --provider anthropic
```

## Para entender (y trampas)

- El modelo por defecto es `claude-opus-5-5`. También están `claude-sonnet-5-5` y `claude-haiku-5-5`; cámbialo con `--model` o `/model anthropic/claude-sonnet-5-5`.
- En estos modelos el thinking no se desactiva: la profundidad se controla con `effort` (`low` a `max`).
- Con API key **sí pagas por token**: un buen momento para añadir `pricing` a `ModelInfo` y mostrar el coste en la barra de estado.

---

[← Paso 25](25-claude-sdk.md) · [Índice](../ROADMAP.md) · [Paso 27 →](27-copilot.md)
