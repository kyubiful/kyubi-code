// Claude con API key (Messages API), usando NUESTRO agent loop.
// Necesita ANTHROPIC_API_KEY, `kyubi login anthropic`, o un perfil de `ant auth login`.
import { cachedModels } from '../../core/model-cache.ts'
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
  readonly fallbackModels = MODELS

  models(): ModelInfo[] {
    return cachedModels(AUTH_KEY, MODELS)
  }

  // Solo los que admiten lo que enviamos (razonamiento adaptativo)
  async fetchModels(signal: AbortSignal): Promise<ModelInfo[]> {
    const client = await this.getClient()
    const models: ModelInfo[] = []
    for await (const model of client.models.list({}, { signal })) {
      const adaptive = model.capabilities?.thinking.types.adaptive.supported
      if (model.lifecycle === 'retired' || adaptive === false) continue
      models.push({
        id: model.id,
        name: model.display_name,
        contextWindow: model.max_input_tokens ?? 200_000,
        maxOutputTokens: model.max_tokens ?? 64_000,
        supportsThinking: true,
      })
    }
    return models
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
