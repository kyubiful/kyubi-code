// Registro de providers: el resto del código pide un provider por su id.
import { forgetModels, refreshModels } from '../core/model-cache.ts'
import type { Provider } from '../core/provider.ts'
import { AnthropicProvider } from './anthropic/index.ts'
import { ClaudeSdkProvider } from './claude-sdk.ts'
import { CopilotProvider } from './copilot/index.ts'
import { MockProvider } from './mock.ts'
import { OpenAIProvider } from './openai/index.ts'

export const providerIds = [
  'mock',
  'openai',
  'claude',
  'anthropic',
  'copilot',
] as const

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
    case 'copilot':
      return new CopilotProvider()
    default:
      throw new Error(
        `Provider desconocido: ${id}. Disponibles: ${providerIds.join(', ')}`,
      )
  }
}

// Login por provider (`kyubi login openai`). Después pide sus modelos
export async function loginProvider(
  id: string,
  print: (text: string) => void = console.log,
): Promise<void> {
  switch (id) {
    case 'openai': {
      const { login } = await import('./openai/auth.ts')
      await login(print)
      break
    }
    case 'anthropic': {
      const { login } = await import('./anthropic/index.ts')
      await login(print)
      break
    }
    case 'copilot': {
      const { login } = await import('./copilot/auth.ts')
      await login(print)
      break
    }
    case 'claude':
      await forgetModels(id)
      // El Agent SDK usa las credenciales de Claude Code
      print(
        'Claude usa el login de Claude Code. Ejecuta en la terminal: claude login',
      )
      return
    default:
      throw new Error(`El provider "${id}" no tiene login`)
  }
  // La lista anterior podía ser de otra cuenta
  await forgetModels(id)
  const provider = createProvider(id)
  if (await refreshModels(provider)) {
    const ids = provider.models().map((m) => m.id)
    print(`Modelos disponibles:\n  ${ids.join('\n  ')}`)
  }
}
