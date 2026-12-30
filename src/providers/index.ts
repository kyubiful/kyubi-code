// Registro de providers: el resto del código pide un provider por su id.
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
    case 'copilot': {
      const { login } = await import('./copilot/auth.ts')
      const { listModels } = await import('./copilot/index.ts')
      await login(print)
      const models = await listModels()
      if (models.length)
        print(`Modelos disponibles en tu plan:\n  ${models.join('\n  ')}`)
      return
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
