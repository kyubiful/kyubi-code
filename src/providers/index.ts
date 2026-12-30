// Registro de providers: el resto del código pide un provider por su id
import type { Provider } from '../core/provider'
import { ClaudeSdkProvider } from './claude-sdk'
import { MockProvider } from './mock'
import { OpenAIProvider } from './openai/index'

export const providerIds = ['mock', 'openai', 'claude'] as const

export function createProvider(id: string): Provider {
  switch (id) {
    case 'mock':
      return new MockProvider(undefined, 20)
    case 'openai':
      return new OpenAIProvider()
    case 'claude':
      return new ClaudeSdkProvider()
    default:
      throw new Error(
        `Provider desconocido: ${id}. Disponibles: ${providerIds.join(', ')}`,
      )
  }
}

// Login/Logout por provider
export async function loginProvider(
  id: string,
  print: (text: string) => void = console.log,
): Promise<void> {
  switch (id) {
    case 'openai': {
      const { login } = await import('./openai/auth')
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
