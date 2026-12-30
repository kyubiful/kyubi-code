// Login con tu suscripción de GitHub Copilot: el mismo flujo que usan los plugins de
// Copilot para editores (y opencode).
//
// OAuth "device flow" (RFC 8628), pensado para aplicaciones sin navegador propio:
// 1. Pedimos un código a GitHub (device_code + user_code).
// 2. El usuario abre github.com/login/device e introduce el user_code.
// 3. Mientras, preguntamos a GitHub cada `interval` segundos si ya lo ha aprobado.
// 4. Recibimos un token de GitHub. No sirve para el chat: se cambia por un token de
//    Copilot, que caduca cada pocos minutos y se renueva con el de GitHub.
import {
  getCredential,
  setCredential,
  type Credential,
} from '../../core/auth-store.ts'
import { ProviderError } from '../../core/provider.ts'

export const AUTH_KEY = 'copilot'
const CLIENT_ID = 'Iv1.b507a08c87ecfe98' // client id público de los plugins de Copilot

// Se pueden cambiar con variables de entorno (los tests usan un servidor local)
export const endpoints = () => ({
  github: process.env.KYUBI_COPILOT_GITHUB_URL ?? 'https://github.com',
  githubApi:
    process.env.KYUBI_COPILOT_GITHUB_API_URL ?? 'https://api.github.com',
  copilot: process.env.KYUBI_COPILOT_API_URL, // si no, la de la cuenta
})

export const apiUrl = (credential: { apiUrl?: string }) =>
  // "||": una URL vacía haría que el SDK de Anthropic usara la suya
  endpoints().copilot || credential.apiUrl || 'https://api.githubcopilot.com'

// Copilot solo responde a clientes que se identifican como un editor conocido.
// Estos valores cambian con las versiones del plugin oficial.
export const EDITOR_HEADERS = {
  'user-agent': 'GitHubCopilotChat/0.35.0',
  'editor-version': 'vscode/1.107.0',
  'editor-plugin-version': 'copilot-chat/0.35.0',
  'copilot-integration-id': 'vscode-chat',
}

type OAuthCredential = Extract<Credential, { type: 'oauth' }>

export async function login(
  print: (text: string) => void = console.log,
): Promise<void> {
  const { github } = endpoints()
  const device = await postJson<{
    device_code: string
    user_code: string
    verification_uri: string
    expires_in: number
    interval: number
  }>(`${github}/login/device/code`, {
    client_id: CLIENT_ID,
    scope: 'read:user',
  })

  print(
    `Abre ${device.verification_uri} e introduce el código: ${device.user_code}`,
  )

  let interval = device.interval * 1000
  const deadline = Date.now() + device.expires_in * 1000
  while (Date.now() < deadline) {
    await Bun.sleep(interval)
    const result = await postJson<{ access_token?: string; error?: string }>(
      `${github}/login/oauth/access_token`,
      {
        client_id: CLIENT_ID,
        device_code: device.device_code,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      },
    )
    if (result.access_token) {
      // El token de GitHub va en refreshToken: con él se pide cada token de Copilot
      const credential = await exchange(result.access_token)
      await setCredential(AUTH_KEY, credential)
      return
    }
    if (result.error === 'authorization_pending') continue // aún no lo ha aprobado
    if (result.error === 'slow_down') {
      interval += 5000 // el RFC pide esperar 5 s más en cada slow_down
      continue
    }
    throw new Error(
      `Login de GitHub fallido: ${result.error ?? 'respuesta inesperada'}`,
    )
  }
  throw new Error(
    'El código ha caducado. Vuelve a ejecutar kyubi login copilot',
  )
}

// Token de Copilot válido, renovándolo si está a punto de caducar
export async function getCopilotToken(
  signal?: AbortSignal,
): Promise<OAuthCredential> {
  const credential = await getCredential(AUTH_KEY)
  if (credential?.type !== 'oauth') {
    throw new ProviderError(
      'No has iniciado sesión en Copilot. Ejecuta: kyubi login copilot',
      'auth',
      false,
    )
  }
  if (credential.expiresAt - Date.now() > 60_000) return credential
  const renewed = await exchange(credential.refreshToken, signal)
  await setCredential(AUTH_KEY, renewed)
  return renewed
}

// Token de GitHub → token de Copilot
async function exchange(
  githubToken: string,
  signal?: AbortSignal,
): Promise<OAuthCredential> {
  let res: Response
  try {
    res = await fetch(`${endpoints().githubApi}/copilot_internal/v2/token`, {
      signal,
      headers: {
        ...EDITOR_HEADERS,
        accept: 'application/json',
        authorization: `token ${githubToken}`, // este endpoint no usa "Bearer"
      },
    })
  } catch (error) {
    throw new ProviderError(`Error de red: ${error}`, 'network', true)
  }
  // Un fallo temporal de GitHub no significa que haya que volver a iniciar sesión
  if (res.status === 429 || res.status >= 500) {
    throw new ProviderError(
      `GitHub respondió ${res.status} al pedir el token de Copilot`,
      res.status === 429 ? 'rate_limit' : 'overloaded',
      true,
    )
  }
  if (!res.ok) {
    throw new ProviderError(
      `GitHub no ha dado un token de Copilot (${res.status}): ${await res.text()}. ¿Tienes una suscripción de Copilot activa?`,
      'auth',
      false,
    )
  }
  const data = (await res.json()) as {
    token: string
    expires_at: number
    endpoints?: { api?: string }
  }
  return {
    type: 'oauth',
    accessToken: data.token,
    refreshToken: githubToken,
    expiresAt: data.expires_at * 1000,
    // Business y Enterprise usan otra URL
    apiUrl: data.endpoints?.api?.replace(/\/+$/, ''),
  }
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      'user-agent': EDITOR_HEADERS['user-agent'],
    },
    body: JSON.stringify(body),
  })
  if (!res.ok)
    throw new Error(`${url} respondió ${res.status}: ${await res.text()}`)
  return (await res.json()) as T
}
