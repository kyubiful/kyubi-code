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
  - `message_delta` trae el `stop_reason`. Las tools solo se ejecutan si es `tool_use`: con `max_tokens` el input puede estar cortado y con `refusal` el modelo ha rechazado seguir.
- **Petición**: thinking adaptativo (`{ type: 'adaptive', display: 'summarized' }`, para poder mostrar el razonamiento), `effort: 'high'`, caché automática (`cache_control` en la petición: cada turno reutiliza el anterior) y `eager_input_streaming` en las tools (nuestro `ToolRegistry` ya valida el input con zod).
- **Fallback del servidor**: si el modelo rechaza una petición, la API la repite con otro modelo adecuado en la misma llamada (`fallbacks: 'default'`, beta `server-side-fallback-2026-07-01`). Haiku no lo admite. Si cambia de modelo a mitad de respuesta, llega un bloque `fallback`: las tools anteriores no se ejecutan, el bloque se guarda como un thinking sin texto y el thinking anterior no se reenvía. Si no lo quieres, quita `fallbacks` y su beta en `providers/anthropic/index.ts`.
- **Comprobación del thinking**: la API exige que no haya cambiado nada antes de cada bloque de thinking, y kyubi cambia cosas (recordatorios, compaction, tools). Con `block_binding: { prefix_mismatch_behavior: 'drop_block' }` (beta `thinking-binding-controls-2026-08-01`) descarta ese thinking en vez de responder con un error 400.
- **El historial nunca termina en el asistente**: estos modelos no lo admiten y pasa tras una compaction a mitad de tarea; se añade un mensaje `Continúa.`.
- **Peticiones sin tools** (resúmenes de compaction): las llamadas y resultados del historial viajan como texto.
- **El agent loop** ya no mezcla dos bloques de thinking seguidos (`core/agent.ts`).
- **Errores**: las clases tipadas del SDK (`RateLimitError`, `AuthenticationError`...) se traducen a `ProviderError`. `maxRetries: 0` porque los reintentos ya los hace nuestro loop.
- **Credenciales**: `kyubi login anthropic` guarda una API key en `~/.kyubi/auth.json`. Sin ella, el SDK usa `ANTHROPIC_API_KEY` o un perfil de `ant auth login`. Dentro de la TUI `/login anthropic` no puede preguntar la key: hazlo desde la terminal.

## Instala

````bash
bun add @anthropic-ai/sdk
````

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `src/core/agent.ts` (cambios)

````diff
@@ -200,14 +200,16 @@ export class Agent implements AgentRunner {
             }
             case 'thinking_delta': {
               const last = blocks.at(-1)
-              if (last?.type === 'thinking') last.text += event.text
+              // Con providerData el bloque ya está cerrado: empieza otro
+              if (last?.type === 'thinking' && !last.providerData)
+                last.text += event.text
               else blocks.push({ type: 'thinking', text: event.text })
               emit(event)
               break
             }
             case 'thinking_end': {
               const last = blocks.at(-1)
-              if (last?.type === 'thinking')
+              if (last?.type === 'thinking' && !last.providerData)
                 last.providerData = event.providerData
               else {
                 blocks.push({
````

### `src/core/agent.test.ts` (cambios)

````diff
@@ -197,3 +197,25 @@ test('tool_use → tool_result → texto: dos turnos', async () => {
     content: 'x',
   })
 })
+
+test('dos bloques de thinking seguidos no se mezclan', async () => {
+  const data = (n: number) => ({ provider: 'x', data: n })
+  const agent = makeAgent({
+    id: 'x',
+    models: () => [],
+    async *stream() {
+      yield { type: 'thinking_delta', text: 'uno' }
+      yield { type: 'thinking_end', providerData: data(1) }
+      yield { type: 'thinking_delta', text: 'dos' }
+      yield { type: 'thinking_end', providerData: data(2) }
+      yield { type: 'thinking_end', providerData: data(3) }
+      yield { type: 'done', stopReason: 'end_turn' }
+    },
+  })
+  await collect(agent.run('hola', signal()))
+  expect(agent.messages[1]!.content).toEqual([
+    { type: 'thinking', text: 'uno', providerData: data(1) },
+    { type: 'thinking', text: 'dos', providerData: data(2) },
+    { type: 'thinking', text: '', providerData: data(3) },
+  ])
+})
````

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

// `toolBlocks: false` (peticiones sin tools, como los resúmenes): la API no admite
// bloques de tools sin declararlas, así que viajan como texto
export function toAnthropicMessages(
  messages: Message[],
  { toolBlocks = true } = {},
): MessageParam[] {
  const result: MessageParam[] = []
  for (const message of messages) {
    const content: BlockParam[] = []
    // Tras un fallback del servidor, el thinking anterior a él no se puede reenviar
    const fallbackAt = message.content.findLastIndex(isFallback)
    for (const [index, block] of message.content.entries()) {
      if (block.type === 'thinking' && index < fallbackAt) continue
      switch (block.type) {
        case 'text':
          if (block.text.trim())
            content.push({ type: 'text', text: block.text }) // la API rechaza textos vacíos
          break
        case 'thinking':
          // El bloque se reenvía tal cual, con su firma. Los de otros providers no sirven.
          if (
            toolBlocks &&
            block.providerData?.provider === PROVIDER_DATA_KEY
          ) {
            content.push(block.providerData.data as BlockParam)
          }
          break
        case 'tool_use':
          if (!toolBlocks) {
            const input = JSON.stringify(block.input)
            content.push({
              type: 'text',
              text: `[Llamada a ${block.name}: ${input}]`,
            })
            break
          }
          content.push({
            type: 'tool_use',
            id: block.id,
            name: block.name,
            // Un JSON mal formado se queda como texto: la API exige un objeto
            input: isObject(block.input) ? block.input : {},
          })
          break
        case 'tool_result':
          if (!toolBlocks) {
            content.push({
              type: 'text',
              text: `[Resultado: ${block.content}]`,
            })
            break
          }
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
  // Estos modelos no admiten que la petición termine en un turno del asistente.
  // Pasa tras una compaction a mitad del loop (resumen + "Entendido")
  if (result.at(-1)?.role === 'assistant') {
    result.push({
      role: 'user',
      content: [{ type: 'text', text: 'Continúa.' }],
    })
  }
  return result
}

function isFallback(block: Message['content'][number]): boolean {
  return (
    block.type === 'thinking' &&
    block.providerData?.provider === PROVIDER_DATA_KEY &&
    (block.providerData.data as { type?: string }).type === 'fallback'
  )
}

function isObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function toAnthropicTools(tools: ToolSpec[]): Anthropic.Beta.BetaTool[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: {
      ...tool.inputSchema,
      type: 'object',
    } as Anthropic.Beta.BetaTool.InputSchema,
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
  | { type: 'fallback'; data: unknown }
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
        } else if (block.type === 'fallback') {
          // Otro modelo sigue desde aquí: las tools anteriores no se ejecutan
          this.toolUses = []
          this.blocks.set(event.index, { type: 'fallback', data: block })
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
            {
              type: 'thinking_end',
              providerData: { provider: PROVIDER_DATA_KEY, data },
            },
          ]
        }
        if (open?.type === 'fallback') {
          // Se guarda en el historial como un thinking sin texto: la API exige
          // recibirlo en el mismo sitio en el siguiente turno
          return [
            {
              type: 'thinking_end',
              providerData: { provider: PROVIDER_DATA_KEY, data: open.data },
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
        // Solo se ejecutan tools si el modelo terminó pidiéndolas: con max_tokens
        // el input puede estar incompleto y con refusal ha rechazado seguir
        if (reason !== 'tool_use') this.toolUses = []
        if (reason === 'refusal') {
          events.push({
            type: 'text_delta',
            text: '\n\n[Claude ha rechazado continuar con esta petición]',
          })
        }
        events.push(...this.toolUses, {
          type: 'usage',
          usage: { ...this.usage },
        })
        const stopReason: StopReason =
          reason === 'max_tokens' || reason === 'model_context_window_exceeded'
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
    const fallbacks = req.model.includes('haiku')
      ? undefined
      : ('default' as const)
    const betas = ['thinking-binding-controls-2026-08-01']
    if (fallbacks) betas.push('server-side-fallback-2026-07-01')

    const mapper = new AnthropicStreamMapper()
    try {
      const stream = client.beta.messages.stream(
        {
          betas,
          fallbacks,
          model: req.model,
          max_tokens: req.maxOutputTokens ?? 64_000,
          system: req.system,
          messages: toAnthropicMessages(req.messages, {
            toolBlocks: req.tools.length > 0,
          }),
          tools: toAnthropicTools(req.tools),
          // Razonamiento adaptativo; "summarized" para poder mostrarlo en la UI.
          // La API comprueba que nada anterior a un thinking haya cambiado, y el
          // harness cambia cosas (recordatorios, compaction, tools): drop_block
          // descarta el thinking afectado en vez de devolver un error
          thinking: {
            type: 'adaptive',
            display: 'summarized',
            block_binding: { prefix_mismatch_behavior: 'drop_block' },
          },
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

  // Uno por petición: así un `kyubi login anthropic` se aplica sin reiniciar
  private async getClient(): Promise<Anthropic> {
    const credential = await getCredential(AUTH_KEY)
    // Los reintentos los hace nuestro agent loop (maxRetries: 0 para no duplicarlos).
    // Sin key guardada, el SDK busca ANTHROPIC_API_KEY o un perfil de `ant auth login`.
    return new Anthropic({
      maxRetries: 0,
      ...(credential?.type === 'api' ? { apiKey: credential.key } : {}),
    })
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
  // Los errores que llegan a mitad del stream no traen status, solo su tipo
  const type = error instanceof Anthropic.APIError ? error.type : undefined
  if (error instanceof Anthropic.RateLimitError || type === 'rate_limit_error')
    return new ProviderError(String(error), 'rate_limit', true)
  if (type === 'overloaded_error' || type === 'api_error')
    return new ProviderError(String(error), 'overloaded', true)
  if (error instanceof Anthropic.BadRequestError)
    return new ProviderError(error.message, 'bad_request', false)
  if (error instanceof Anthropic.APIConnectionError)
    return new ProviderError(error.message, 'network', true)
  if (error instanceof Anthropic.APIError && (error.status ?? 0) >= 500) {
    return new ProviderError(error.message, 'overloaded', true) // 500, 529 overloaded...
  }
  if (error instanceof Anthropic.APIError)
    return new ProviderError(error.message, 'bad_request', false)
  const message = String(error instanceof Error ? error.message : error)
  if (error instanceof Anthropic.CredentialsError) {
    return new ProviderError(
      `Anthropic: ${message}. Prueba: kyubi login anthropic`,
      'auth',
      false,
    )
  }
  // Lo demás suele ser la conexión cortada a mitad del stream
  return new ProviderError(message, 'network', true)
}

// `kyubi login anthropic`: guarda la API key en ~/.kyubi/auth.json
export async function login(
  print: (text: string) => void = console.log,
): Promise<void> {
  // La TUI tiene la terminal en modo raw: no se puede preguntar desde dentro
  if (process.stdin.isTTY && process.stdin.isRaw)
    throw new Error('Ejecuta en otra terminal: kyubi login anthropic')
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
import { removeCredential, setCredential } from '../../core/auth-store.ts'
import { Agent } from '../../core/agent.ts'
import { ToolRegistry } from '../../core/tools.ts'
import type { Message } from '../../core/types.ts'
import { echoTool } from '../../tools/echo.ts'
import {
  AnthropicStreamMapper,
  toAnthropicMessages,
  toAnthropicTools,
} from './convert.ts'
import { AnthropicProvider, login } from './index.ts'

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
  expect(second.thinking).toMatchObject({
    type: 'adaptive',
    display: 'summarized',
  })
  expect(second.cache_control).toEqual({ type: 'ephemeral' })
  // Si el historial cambia, la API descarta el thinking afectado en vez de fallar
  expect(requests[1]!.thinking).toMatchObject({
    block_binding: { prefix_mismatch_behavior: 'drop_block' },
  })
  expect(requests[1]!.fallbacks).toBe('default')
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
    { id: '3', role: 'user', content: [{ type: 'text', text: 'sigue' }] },
  ]
  expect(toAnthropicMessages(messages)).toEqual([
    { role: 'user', content: [{ type: 'text', text: 'hola' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'respuesta' }] },
    { role: 'user', content: [{ type: 'text', text: 'sigue' }] },
  ])
})

const toolBlock = (index: number, json: string) => [
  {
    type: 'content_block_start',
    index,
    content_block: { type: 'tool_use', id: `t${index}`, name: 'echo' },
  },
  {
    type: 'content_block_delta',
    index,
    delta: { type: 'input_json_delta', partial_json: json },
  },
  { type: 'content_block_stop', index },
]
const ending = (stop_reason: string) => ({
  type: 'message_delta',
  delta: { stop_reason },
  usage: { output_tokens: 1 },
})
const map = (events: object[]) => {
  const mapper = new AnthropicStreamMapper()
  return events.flatMap((event) => mapper.map(event as never))
}

for (const reason of [
  'max_tokens',
  'model_context_window_exceeded',
  'refusal',
]) {
  test(`con stop_reason ${reason} no se ejecuta ninguna tool`, () => {
    const events = map([...toolBlock(0, '{}'), ending(reason)])
    expect(events.filter((e) => e.type === 'tool_use')).toEqual([])
  })
}

const fallbackBlock = {
  type: 'fallback',
  from: { model: 'a' },
  to: { model: 'b' },
}

test('un fallback a mitad de respuesta descarta las tools anteriores y guarda el bloque', () => {
  const events = map([
    ...toolBlock(0, '{}'),
    { type: 'content_block_start', index: 1, content_block: fallbackBlock },
    { type: 'content_block_stop', index: 1 },
    ...toolBlock(2, '{}'),
    ending('tool_use'),
  ])
  expect(events.flatMap((e) => (e.type === 'tool_use' ? [e.id] : []))).toEqual([
    't2',
  ])
  expect(events[0]).toEqual({
    type: 'thinking_end',
    providerData: { provider: 'anthropic', data: fallbackBlock },
  })
})

test('el thinking anterior a un fallback no se reenvía', () => {
  const thinking = (data: object) => ({
    type: 'thinking' as const,
    text: '',
    providerData: { provider: 'anthropic', data },
  })
  const before = { type: 'thinking', thinking: 'a', signature: '1' }
  const after = { type: 'thinking', thinking: 'b', signature: '2' }
  const [message] = toAnthropicMessages([
    {
      id: '1',
      role: 'assistant',
      content: [thinking(before), thinking(fallbackBlock), thinking(after)],
    },
  ])
  expect(message!.content as unknown).toEqual([fallbackBlock, after])
})

test('un input de tool mal formado no estropea el historial', () => {
  const [message] = toAnthropicMessages([
    {
      id: '1',
      role: 'assistant',
      content: [{ type: 'tool_use', id: 't', name: 'echo', input: '{"a":' }],
    },
  ])
  expect(message!.content).toEqual([
    { type: 'tool_use', id: 't', name: 'echo', input: {} },
  ])
})

test('el esquema de una tool siempre declara type object', () => {
  const [tool] = toAnthropicTools([
    { name: 't', description: 'd', inputSchema: { properties: {} } },
  ])
  expect(tool!.input_schema.type).toBe('object')
})

// Los resúmenes de compaction van sin tools, pero el historial las usó
test('sin tools, las llamadas del historial viajan como texto', () => {
  const [assistant, user] = toAnthropicMessages(
    [
      {
        id: '1',
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 't', name: 'echo', input: { text: 'x' } },
        ],
      },
      {
        id: '2',
        role: 'user',
        content: [
          {
            type: 'tool_result',
            toolUseId: 't',
            content: 'x',
            isError: false,
          },
        ],
      },
    ],
    { toolBlocks: false },
  )
  expect(assistant!.content).toEqual([
    { type: 'text', text: '[Llamada a echo: {"text":"x"}]' },
  ])
  expect(user!.content).toEqual([{ type: 'text', text: '[Resultado: x]' }])
})

test('un overloaded a mitad del stream es reintentable', async () => {
  const overloaded = Bun.serve({
    port: 0,
    fetch: () =>
      new Response(
        sse([
          {
            type: 'error',
            error: { type: 'overloaded_error', message: 'Overloaded' },
          },
        ]),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
  })
  process.env.ANTHROPIC_BASE_URL = overloaded.url.origin
  process.env.ANTHROPIC_API_KEY = 'test-key'
  try {
    const stream = new AnthropicProvider().stream(
      { model: 'claude-haiku-5-5', system: '', messages: [], tools: [] },
      new AbortController().signal,
    )
    await expect(Array.fromAsync(stream)).rejects.toMatchObject({
      kind: 'overloaded',
      retryable: true,
    })
  } finally {
    delete process.env.ANTHROPIC_BASE_URL
    delete process.env.ANTHROPIC_API_KEY
    overloaded.stop()
  }
})

test('/login dentro de la TUI no lee de la terminal', async () => {
  const { isTTY, isRaw } = process.stdin
  Object.assign(process.stdin, { isTTY: true, isRaw: true })
  try {
    await expect(login(() => {})).rejects.toThrow('kyubi login anthropic')
  } finally {
    Object.assign(process.stdin, { isTTY, isRaw })
  }
})

test('una key nueva se usa sin reiniciar', async () => {
  const seen: (string | null)[] = []
  const unauthorized = Bun.serve({
    port: 0,
    fetch: (req) => {
      seen.push(
        req.headers.get('authorization') ?? req.headers.get('x-api-key'),
      )
      return Response.json(
        {
          type: 'error',
          error: { type: 'authentication_error', message: 'no' },
        },
        { status: 401 },
      )
    },
  })
  process.env.ANTHROPIC_BASE_URL = unauthorized.url.origin
  const provider = new AnthropicProvider()
  const call = () =>
    Array.fromAsync(
      provider.stream(
        { model: 'claude-opus-5-5', system: '', messages: [], tools: [] },
        new AbortController().signal,
      ),
    ).catch(() => {})
  try {
    await setCredential('anthropic', { type: 'api', key: 'vieja' })
    await call()
    await setCredential('anthropic', { type: 'api', key: 'nueva' })
    await call()
    expect(seen.map((key) => key?.replace('Bearer ', ''))).toEqual([
      'vieja',
      'nueva',
    ])
  } finally {
    await removeCredential('anthropic')
    delete process.env.ANTHROPIC_BASE_URL
    unauthorized.stop(true)
  }
})

// Pasa tras una compaction a mitad del loop: resumen + "Entendido"
test('el historial enviado nunca termina en un turno del asistente', () => {
  const result = toAnthropicMessages([
    { id: '1', role: 'user', content: [{ type: 'text', text: 'resumen' }] },
    {
      id: '2',
      role: 'assistant',
      content: [{ type: 'text', text: 'Entendido.' }],
    },
  ])
  expect(result.at(-1)).toEqual({
    role: 'user',
    content: [{ type: 'text', text: 'Continúa.' }],
  })
})
````

## Comprueba

```bash
bun test                       # 207 tests: el loop completo contra un servidor que simula la Messages API
bun src/cli.ts login anthropic
bun src/cli.ts -p "lee package.json y resume el proyecto" --provider anthropic
```

## Para entender (y trampas)

- El modelo por defecto es `claude-opus-5-5`. También están `claude-sonnet-5-5` y `claude-haiku-5-5`; cámbialo con `--model` o `/model anthropic/claude-sonnet-5-5`.
- La profundidad del razonamiento se controla con `effort` (`low` a `max`).
- Con API key **sí pagas por token**: un buen momento para añadir `pricing` a `ModelInfo` y mostrar el coste en la barra de estado.

---

[← Paso 25](25-claude-sdk.md) · [Índice](../ROADMAP.md) · [Paso 27 →](27-copilot.md)
