// Provider de GitHub Copilot: varios modelos (GPT, Claude, Gemini...) con tu
// suscripción de Copilot.
//
// Como opencode, cada modelo se pide por la API que anuncia /models: la Messages
// API de Anthropic (Claude), la Responses API de OpenAI (GPT-5 y posteriores) o
// Chat Completions (el resto). Se reutilizan los traductores de cada provider.
//
// Ojo: no es una API pública documentada. Las cabeceras imitan al plugin oficial
// de VS Code (ver EDITOR_HEADERS) y pueden dejar de funcionar si GitHub las cambia.
import Anthropic from '@anthropic-ai/sdk'
import { cachedModels } from '../../core/model-cache.ts'
import type {
  ModelInfo,
  Provider,
  ProviderEvent,
  StreamRequest,
} from '../../core/provider.ts'
import { ProviderError } from '../../core/provider.ts'
import type { Message } from '../../core/types.ts'
import {
  AnthropicStreamMapper,
  toAnthropicMessages,
  toAnthropicTools,
} from '../anthropic/convert.ts'
import {
  ResponsesStreamMapper,
  toResponsesInput,
  toResponsesTools,
  type ResponsesStreamEvent,
} from '../openai/convert.ts'
import { parseSSE } from '../sse.ts'
import { apiUrl, EDITOR_HEADERS, getCopilotToken } from './auth.ts'
import { ChatStreamMapper, toChatMessages, toChatTools } from './convert.ts'

type Api = NonNullable<ModelInfo['api']>
// Cómo se llega a la API en una petición concreta
type Target = { url: string; headers: Record<string, string>; token: string }

// El razonamiento de cada API solo se puede reenviar a la misma API
const MESSAGES_KEY = 'copilot-messages'
const RESPONSES_KEY = 'copilot-responses'

// Qué modelos tienes depende de tu plan. `kyubi login copilot` lista los tuyos;
// con --model puedes usar cualquier otro id.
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

  // Los que permite tu plan, con la API por la que se pide cada uno
  async fetchModels(signal: AbortSignal): Promise<ModelInfo[]> {
    const credential = await getCopilotToken(signal)
    const res = await fetch(`${apiUrl(credential)}/models`, {
      headers: {
        ...EDITOR_HEADERS,
        authorization: `Bearer ${credential.accessToken}`,
      },
      signal,
    })
    if (!res.ok) throw toProviderError(res.status, await res.text())
    const data = (await res.json()) as { data: RemoteModel[] }
    return data.data.flatMap((m) => {
      const api = m.supported_endpoints
        ? advertisedApi(m.supported_endpoints)
        : fallbackApi(m.id)
      const usable =
        m.model_picker_enabled &&
        m.policy?.state !== 'disabled' &&
        m.capabilities?.type !== 'embeddings'
      if (!usable || !api) return []
      const limits = m.capabilities?.limits
      const supports = m.capabilities?.supports
      return {
        id: m.id,
        name: m.name ?? m.id,
        api,
        contextWindow:
          limits?.max_prompt_tokens ??
          limits?.max_context_window_tokens ??
          128_000,
        maxOutputTokens: limits?.max_output_tokens ?? 16_000,
        supportsThinking:
          api === 'messages'
            ? (supports?.adaptive_thinking ?? false)
            : api === 'responses' && !!supports?.reasoning_effort?.length,
      }
    })
  }

  async *stream(
    req: StreamRequest,
    signal: AbortSignal,
  ): AsyncIterable<ProviderEvent> {
    const info = this.models().find((m) => m.id === req.model)
    const api = info?.api ?? fallbackApi(req.model)
    // "agent" si la petición sigue a una tool (no la ha escrito el usuario)
    const last = req.messages.at(-1)
    const initiator =
      last?.role === 'assistant' ||
      last?.content.some((block) => block.type === 'tool_result')
        ? 'agent'
        : 'user'

    const credential = await getCopilotToken()
    const target: Target = {
      url: apiUrl(credential),
      token: credential.accessToken,
      headers: {
        ...EDITOR_HEADERS,
        'openai-intent': 'conversation-edits',
        'x-initiator': initiator,
      },
    }
    const send = (request: StreamRequest) =>
      api === 'messages'
        ? streamMessages(request, info, target, signal)
        : api === 'responses'
          ? streamResponses(request, info, target, signal)
          : streamChat(request, target, signal)

    let started = false
    try {
      for await (const event of send(req)) {
        started = true
        yield event
      }
    } catch (error) {
      // Copilot puede rechazar el razonamiento de turnos anteriores (historial
      // cambiado, otra cuenta...): se repite una vez sin él
      const rejected =
        !started &&
        error instanceof ProviderError &&
        error.kind === 'bad_request' &&
        /thinking|reasoning|encrypted|different conversation/i.test(
          error.message,
        ) &&
        hasThinking(req.messages)
      if (!rejected) throw error
      yield* send({ ...req, messages: withoutThinking(req.messages) })
    }
  }
}

type RemoteModel = {
  id: string
  name?: string
  model_picker_enabled?: boolean
  policy?: { state?: string }
  supported_endpoints?: string[]
  capabilities?: {
    type?: string
    limits?: {
      max_prompt_tokens?: number
      max_context_window_tokens?: number
      max_output_tokens?: number
    }
    supports?: {
      adaptive_thinking?: boolean
      reasoning_effort?: string[]
    }
  }
}

function advertisedApi(supported: string[]): Api | undefined {
  if (supported.includes('/v1/messages')) return 'messages'
  if (supported.includes('/responses')) return 'responses'
  if (supported.includes('/chat/completions')) return 'chat'
  return undefined
}

// Sin el dato de /models: GPT-5 y posteriores (salvo gpt-5-mini), Grok y MAI Code
// solo responden en /responses
function fallbackApi(model: string): Api {
  const gpt = /^gpt-(\d+)/.exec(model)
  if (gpt && Number(gpt[1]) >= 5 && !model.startsWith('gpt-5-mini'))
    return 'responses'
  if (model.startsWith('grok-') || model.startsWith('mai-code-'))
    return 'responses'
  return 'chat'
}

function hasThinking(messages: Message[]): boolean {
  return messages.some((m) => m.content.some((b) => b.type === 'thinking'))
}

function withoutThinking(messages: Message[]): Message[] {
  return messages.map((m) => ({
    ...m,
    content: m.content.filter((b) => b.type !== 'thinking'),
  }))
}

async function post(
  path: string,
  body: object,
  target: Target,
  signal: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
  let res: Response
  try {
    res = await fetch(`${target.url}${path}`, {
      method: 'POST',
      headers: {
        ...target.headers,
        authorization: `Bearer ${target.token}`,
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: JSON.stringify(body),
      signal,
    })
  } catch (error) {
    if (signal.aborted) throw error
    throw new ProviderError(`Error de red: ${error}`, 'network', true)
  }
  if (!res.ok || !res.body) throw toProviderError(res.status, await res.text())
  return res.body
}

// Los errores al leer el stream (conexión cortada, JSON a medias) se reintentan
function readError(error: unknown, signal: AbortSignal): unknown {
  if (signal.aborted || error instanceof ProviderError) return error
  return new ProviderError(`Error de red: ${error}`, 'network', true)
}

const cut = () =>
  new ProviderError(
    'Copilot: la respuesta se ha cortado antes de terminar',
    'network',
    true,
  )

async function* streamChat(
  req: StreamRequest,
  target: Target,
  signal: AbortSignal,
): AsyncIterable<ProviderEvent> {
  const stream = await post(
    '/chat/completions',
    {
      model: req.model,
      messages: toChatMessages(req.system, req.messages, {
        toolBlocks: req.tools.length > 0,
      }),
      tools: req.tools.length ? toChatTools(req.tools) : undefined,
      stream: true,
      stream_options: { include_usage: true }, // para recibir los tokens usados
    },
    target,
    signal,
  )
  const mapper = new ChatStreamMapper()
  try {
    for await (const sse of parseSSE(stream)) {
      if (sse.data === '[DONE]') break
      yield* mapper.map(JSON.parse(sse.data))
    }
  } catch (error) {
    throw readError(error, signal)
  }
  yield* mapper.end()
}

async function* streamResponses(
  req: StreamRequest,
  info: ModelInfo | undefined,
  target: Target,
  signal: AbortSignal,
): AsyncIterable<ProviderEvent> {
  const stream = await post(
    '/responses',
    {
      model: req.model,
      instructions: req.system,
      input: toResponsesInput(req.messages, RESPONSES_KEY),
      tools: req.tools.length ? toResponsesTools(req.tools) : undefined,
      reasoning: info?.supportsThinking ? { summary: 'auto' } : undefined,
      include: ['reasoning.encrypted_content'],
      store: false,
      stream: true,
    },
    target,
    signal,
  )
  const mapper = new ResponsesStreamMapper(RESPONSES_KEY)
  let done = false
  try {
    for await (const sse of parseSSE(stream)) {
      if (sse.data === '[DONE]') break
      const event = JSON.parse(sse.data) as ResponsesStreamEvent
      if (event.type === 'response.failed' || event.type === 'error') {
        throw new ProviderError(
          `Copilot: ${sse.data.slice(0, 500)}`,
          'overloaded',
          /rate.?limit|overloaded|server_error/i.test(sse.data),
        )
      }
      for (const mapped of mapper.map(event)) {
        done ||= mapped.type === 'done'
        yield mapped
      }
    }
  } catch (error) {
    throw readError(error, signal)
  }
  if (!done) throw cut()
}

// El SDK añade cabeceras del entorno (ANTHROPIC_CUSTOM_HEADERS), que pueden llevar
// credenciales de Anthropic o pisar el token: solo salen las que se indican aquí
function onlyHeaders(target: Target) {
  return (url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers({
      ...target.headers,
      authorization: `Bearer ${target.token}`,
      'content-type': 'application/json',
      accept: 'application/json',
      'anthropic-version': '2023-06-01',
    })
    return fetch(url, { ...init, headers })
  }
}

async function* streamMessages(
  req: StreamRequest,
  info: ModelInfo | undefined,
  target: Target,
  signal: AbortSignal,
): AsyncIterable<ProviderEvent> {
  const client = new Anthropic({
    baseURL: target.url,
    // apiKey null: tu ANTHROPIC_API_KEY nunca debe salir hacia Copilot
    apiKey: null,
    authToken: target.token,
    fetch: onlyHeaders(target),
    maxRetries: 0, // los reintentos los hace nuestro agent loop
  })
  const messages = toAnthropicMessages(req.messages, {
    toolBlocks: req.tools.length > 0,
    key: MESSAGES_KEY,
  })
  // Caché de prompts: se marca el final del system y del historial
  const cache_control = { type: 'ephemeral' as const }
  const content = messages.at(-1)?.content
  if (Array.isArray(content) && content.length) {
    content[content.length - 1] = {
      ...content.at(-1)!,
      cache_control,
    } as (typeof content)[number]
  }
  const mapper = new AnthropicStreamMapper(MESSAGES_KEY)
  let done = false
  try {
    const stream = client.beta.messages.stream(
      {
        model: req.model,
        max_tokens: req.maxOutputTokens ?? info?.maxOutputTokens ?? 16_000,
        system: req.system
          ? [{ type: 'text', text: req.system, cache_control }]
          : undefined,
        messages,
        // Sin eager_input_streaming: es propio de la API de Anthropic
        tools: req.tools.length
          ? toAnthropicTools(req.tools).map(
              ({ eager_input_streaming: _, ...tool }) => tool,
            )
          : undefined,
        thinking: info?.supportsThinking
          ? { type: 'adaptive', display: 'summarized' }
          : undefined,
      },
      { signal },
    )
    for await (const event of stream) {
      for (const mapped of mapper.map(event)) {
        done ||= mapped.type === 'done'
        yield mapped
      }
    }
  } catch (error) {
    if (signal.aborted || !(error instanceof Anthropic.APIError))
      throw readError(error, signal)
    if (error.status) throw toProviderError(error.status, error.message)
    // A mitad del stream no hay status, solo el tipo (o se ha cortado la red)
    throw new ProviderError(
      `Copilot: ${error.message}`,
      error.type === 'rate_limit_error' ? 'rate_limit' : 'overloaded',
      true,
    )
  }
  if (!done) throw cut()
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
