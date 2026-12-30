// Traducción entre el formato interno y la Chat Completions API (el formato
// "clásico" de OpenAI, que Copilot y muchos otros servicios imitan).
// Es el tercer formato que traduce el harness: compáralo con openai/ y anthropic/.
import type {
  ProviderEvent,
  StopReason,
  ToolSpec,
} from '../../core/provider.ts'
import { ProviderError } from '../../core/provider.ts'
import type { Message } from '../../core/types.ts'

// --- Tipos (simplificados) de Chat Completions -------------------------------------

type ToolCall = {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string }

type Chunk = {
  error?: { message?: string }
  choices?: {
    delta?: {
      content?: string | null
      tool_calls?: {
        index: number
        id?: string
        function?: { name?: string; arguments?: string }
      }[]
    }
    finish_reason?: string | null
  }[]
  usage?: {
    prompt_tokens: number
    completion_tokens: number
    prompt_tokens_details?: { cached_tokens?: number }
  } | null
}

// --- Mensajes internos → API --------------------------------------------------------

// Diferencias con el formato interno:
// - el system prompt es un mensaje más (el primero);
// - cada tool_result es un mensaje propio con role "tool";
// - los argumentos de las tools van como string JSON;
// - no hay bloques de thinking: se descartan.
//
// `toolBlocks: false` (peticiones sin tools, como los resúmenes): los modelos de
// Anthropic no admiten llamadas sin las tools declaradas, así que viajan como texto
export function toChatMessages(
  system: string,
  messages: Message[],
  { toolBlocks = true } = {},
): ChatMessage[] {
  const result: ChatMessage[] = [{ role: 'system', content: system }]
  for (const message of messages) {
    const texts: string[] = []
    const toolCalls: ToolCall[] = []
    for (const block of message.content) {
      if (block.type === 'text') {
        if (block.text.trim()) texts.push(block.text)
      } else if (block.type === 'tool_use') {
        if (!toolBlocks) {
          texts.push(
            `[Llamada a ${block.name}: ${JSON.stringify(block.input)}]`,
          )
          continue
        }
        toolCalls.push({
          id: block.id,
          type: 'function',
          function: {
            name: block.name,
            // Un JSON mal formado se queda como texto: la API exige un objeto
            arguments: JSON.stringify(isObject(block.input) ? block.input : {}),
          },
        })
      } else if (block.type === 'tool_result') {
        if (!toolBlocks) {
          texts.push(`[Resultado: ${block.content}]`)
          continue
        }
        result.push({
          role: 'tool',
          tool_call_id: block.toolUseId,
          content: block.content,
        })
      }
    }
    const text = texts.join('\n\n')
    if (message.role === 'assistant') {
      if (text || toolCalls.length) {
        result.push({
          role: 'assistant',
          content: text || null,
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        })
      }
    } else if (text) {
      // Los mensajes en cola van después de los tool_result (ya añadidos arriba)
      result.push({ role: 'user', content: text })
    }
  }
  // Los modelos de Anthropic no admiten que la petición termine en un turno del
  // asistente. Pasa tras una compaction a mitad del loop (resumen + "Entendido")
  if (result.at(-1)?.role === 'assistant')
    result.push({ role: 'user', content: 'Continúa.' })
  return result
}

function isObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function toChatTools(tools: ToolSpec[]) {
  return tools.map((tool) => ({
    type: 'function' as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    },
  }))
}

// --- Chunks del stream → ProviderEvent ------------------------------------------------

// Los tool calls llegan a trozos, identificados por `index`: el primer trozo trae
// id y nombre, y los siguientes van añadiendo partes del string de argumentos.
export class ChatStreamMapper {
  private calls = new Map<number, { id: string; name: string; args: string }>()
  private finish: string | null = null
  private ended = false

  map(chunk: Chunk): ProviderEvent[] {
    if (chunk.error) {
      throw new ProviderError(
        `Copilot: ${chunk.error.message ?? 'error en el stream'}`,
        'overloaded',
        true,
      )
    }
    const events: ProviderEvent[] = []
    for (const choice of chunk.choices ?? []) {
      const delta = choice.delta
      if (delta?.content)
        events.push({ type: 'text_delta', text: delta.content })
      for (const call of delta?.tool_calls ?? []) {
        const current = this.calls.get(call.index) ?? {
          id: '',
          name: '',
          args: '',
        }
        if (call.id) current.id = call.id
        if (call.function?.name) current.name += call.function.name
        if (call.function?.arguments) current.args += call.function.arguments
        this.calls.set(call.index, current)
      }
      if (choice.finish_reason) this.finish = choice.finish_reason
    }
    // Con stream_options.include_usage, el uso llega en un último chunk sin choices
    if (chunk.usage) {
      events.push({
        type: 'usage',
        usage: {
          inputTokens: chunk.usage.prompt_tokens,
          outputTokens: chunk.usage.completion_tokens,
          cachedTokens: chunk.usage.prompt_tokens_details?.cached_tokens ?? 0,
        },
      })
    }
    return events
  }

  // Al terminar el stream ([DONE]): los tool calls ya están completos
  end(): ProviderEvent[] {
    if (this.ended) return []
    this.ended = true
    // Sin finish_reason la respuesta no ha terminado: se ha cortado el stream
    if (!this.finish) {
      throw new ProviderError(
        'Copilot: la respuesta se ha cortado antes de terminar',
        'network',
        true,
      )
    }
    const events: ProviderEvent[] = []
    // Con "length" el JSON de los argumentos puede estar cortado y con
    // "content_filter" la respuesta se ha bloqueado: no se ejecuta nada
    const blocked = this.finish === 'length' || this.finish === 'content_filter'
    if (!blocked) {
      for (const call of [...this.calls.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, c]) => c)) {
        events.push({
          type: 'tool_use',
          id: call.id,
          name: call.name,
          input: parseArguments(call.args),
        })
      }
    }
    if (this.finish === 'content_filter') {
      events.push({
        type: 'text_delta',
        text: '\n\n[Copilot ha bloqueado la respuesta con su filtro de contenido]',
      })
    }
    const stopReason: StopReason =
      this.finish === 'length'
        ? 'max_tokens'
        : !blocked && this.calls.size
          ? 'tool_use'
          : 'end_turn'
    events.push({ type: 'done', stopReason })
    return events
  }
}

function parseArguments(args: string): unknown {
  try {
    return JSON.parse(args || '{}')
  } catch {
    return args
  }
}
