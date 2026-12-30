// Provider de GitHub Copilot: varios modelos (GPT, Claude, Gemini...) con tu
// suscripción de Copilot, a través de su API compatible con Chat Completions.
//
// Ojo: no es una API pública documentada. Las cabeceras imitan al plugin oficial
// de VS Code (ver EDITOR_HEADERS) y pueden dejar de funcionar si GitHub las cambia.
import { cachedModels } from '../../core/model-cache.ts'
import type {
  ModelInfo,
  Provider,
  ProviderEvent,
  StreamRequest,
} from '../../core/provider.ts'
import { ProviderError } from '../../core/provider.ts'
import { parseSSE } from '../sse.ts'
import { EDITOR_HEADERS, endpoints, getCopilotToken } from './auth.ts'
import { ChatStreamMapper, toChatMessages, toChatTools } from './convert.ts'

// Qué modelos tienes depende de tu plan. `kyubi login copilot` lista los tuyos;
// con --model puedes usar cualquier otro id que admita /chat/completions (los GPT-5
// y posteriores no: solo funcionan con la Responses API).
const MODELS: ModelInfo[] = [
  ['claude-sonnet-5.6', 'Claude Sonnet 5.6'],
  ['claude-opus-5.5', 'Claude Opus 5.5'],
  ['claude-haiku-5.5', 'Claude Haiku 5.5'],
].map(([id, name]) => ({
  id: id!,
  name: name!,
  // Límites prudentes: la ventana de 1M solo la ofrecen los clientes de GitHub
  contextWindow: 128_000,
  maxOutputTokens: 16_000,
}))

export class CopilotProvider implements Provider {
  readonly id = 'copilot'

  readonly fallbackModels = MODELS

  models(): ModelInfo[] {
    return cachedModels('copilot', MODELS)
  }

  // Los que permite tu plan y admiten /chat/completions
  async fetchModels(signal: AbortSignal): Promise<ModelInfo[]> {
    const { accessToken } = await getCopilotToken(signal)
    const res = await fetch(`${endpoints().copilot}/models`, {
      headers: { ...EDITOR_HEADERS, authorization: `Bearer ${accessToken}` },
      signal,
    })
    if (!res.ok) throw toProviderError(res.status, await res.text())
    const data = (await res.json()) as {
      data: {
        id: string
        name?: string
        model_picker_enabled?: boolean
        capabilities?: {
          type?: string
          limits?: {
            max_prompt_tokens?: number
            max_context_window_tokens?: number
            max_output_tokens?: number
          }
        }
        supported_endpoints?: string[]
      }[]
    }
    return data.data
      .filter(
        (m) =>
          m.model_picker_enabled &&
          m.capabilities?.type !== 'embeddings' &&
          // Sin el campo, se asume que admite /chat/completions
          (m.supported_endpoints?.includes('/chat/completions') ?? true),
      )
      .map((m) => {
        const limits = m.capabilities?.limits
        return {
          id: m.id,
          name: m.name ?? m.id,
          contextWindow:
            limits?.max_prompt_tokens ??
            limits?.max_context_window_tokens ??
            128_000,
          maxOutputTokens: limits?.max_output_tokens ?? 16_000,
        }
      })
  }

  async *stream(
    req: StreamRequest,
    signal: AbortSignal,
  ): AsyncIterable<ProviderEvent> {
    const messages = toChatMessages(req.system, req.messages, {
      toolBlocks: req.tools.length > 0,
    })
    const body = JSON.stringify({
      model: req.model,
      messages,
      tools: req.tools.length ? toChatTools(req.tools) : undefined,
      stream: true,
      stream_options: { include_usage: true }, // para recibir los tokens usados
    })
    // "agent" si la petición sigue a una tool (no la ha escrito el usuario)
    // Se mira el historial, no `messages`, que puede llevar un "Continúa." añadido
    const last = req.messages.at(-1)
    const initiator =
      last?.role === 'assistant' ||
      last?.content.some((block) => block.type === 'tool_result')
        ? 'agent'
        : 'user'

    const { accessToken } = await getCopilotToken()
    let res: Response
    try {
      res = await fetch(`${endpoints().copilot}/chat/completions`, {
        method: 'POST',
        headers: {
          ...EDITOR_HEADERS,
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
          accept: 'text/event-stream',
          'openai-intent': 'conversation-edits',
          'x-initiator': initiator,
        },
        body,
        signal,
      })
    } catch (error) {
      if (signal.aborted) throw error
      throw new ProviderError(`Error de red: ${error}`, 'network', true)
    }
    if (!res.ok || !res.body)
      throw toProviderError(res.status, await res.text())

    const mapper = new ChatStreamMapper()
    try {
      for await (const sse of parseSSE(res.body)) {
        if (sse.data === '[DONE]') break
        yield* mapper.map(JSON.parse(sse.data))
      }
    } catch (error) {
      if (signal.aborted || error instanceof ProviderError) throw error
      throw new ProviderError(`Error de red: ${error}`, 'network', true)
    }
    yield* mapper.end()
  }
}

function toProviderError(status: number, body: string): ProviderError {
  const message = `Copilot respondió ${status}: ${body.slice(0, 500)}`
  if (status === 401 || status === 403) {
    return new ProviderError(
      `${message}. Prueba: kyubi login copilot`,
      'auth',
      false,
    )
  }
  if (status === 429) return new ProviderError(message, 'rate_limit', true)
  if (status >= 500) return new ProviderError(message, 'overloaded', true)
  return new ProviderError(message, 'bad_request', false)
}
