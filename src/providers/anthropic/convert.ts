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
  // `key`: de quién son los bloques de thinking que se pueden reenviar
  { toolBlocks = true, key = PROVIDER_DATA_KEY } = {},
): MessageParam[] {
  const result: MessageParam[] = []
  for (const message of messages) {
    const content: BlockParam[] = []
    // Tras un fallback del servidor, el thinking anterior a él no se puede reenviar
    const fallbackAt = message.content.findLastIndex((b) => isFallback(b, key))
    for (const [index, block] of message.content.entries()) {
      if (block.type === 'thinking' && index < fallbackAt) continue
      switch (block.type) {
        case 'text':
          if (block.text.trim())
            content.push({ type: 'text', text: block.text }) // la API rechaza textos vacíos
          break
        case 'thinking':
          // El bloque se reenvía tal cual, con su firma. Los de otros providers no sirven.
          if (toolBlocks && block.providerData?.provider === key) {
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

function isFallback(block: Message['content'][number], key: string): boolean {
  return (
    block.type === 'thinking' &&
    block.providerData?.provider === key &&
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

  constructor(private key: string = PROVIDER_DATA_KEY) {}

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
              providerData: { provider: this.key, data },
            },
          ]
        }
        if (open?.type === 'redacted_thinking') {
          const data = { type: 'redacted_thinking', data: open.data }
          return [
            {
              type: 'thinking_end',
              providerData: { provider: this.key, data },
            },
          ]
        }
        if (open?.type === 'fallback') {
          // Se guarda en el historial como un thinking sin texto: la API exige
          // recibirlo en el mismo sitio en el siguiente turno
          return [
            {
              type: 'thinking_end',
              providerData: { provider: this.key, data: open.data },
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
