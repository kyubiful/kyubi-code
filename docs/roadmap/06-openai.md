[← Paso 5](05-agent-loop.md) · [Índice](../ROADMAP.md) · [Paso 7 →](07-usage.md)

# Paso 6 — Provider de OpenAI con la suscripción de ChatGPT

*Fase B — Primer modelo real*

**Objetivo**: el primer modelo real (GPT y Codex) usando tu suscripción de ChatGPT Plus/Pro, con el mismo flujo de login que Codex CLI.

### El login: OAuth 2.0 con PKCE (`providers/openai/auth.ts`)

1. Se genera un secreto aleatorio (`code_verifier`) y su hash SHA-256 (`code_challenge`).
2. Se abre el navegador en la página de login de OpenAI, enviando solo el hash.
3. Tras el login, OpenAI redirige a `http://localhost:1455/auth/callback?code=...`. Un servidor local (`Bun.serve`) recoge el `code`.
4. Se canjea `code` + `code_verifier` por tokens. Como solo nosotros conocemos el verifier, quien intercepte el `code` no puede canjearlo.

Los tokens se guardan en `~/.kyubi/auth.json` con permisos 600 (`core/auth-store.ts`) y se refrescan solos cuando van a caducar. El `refresh_token` rota: cada refresco devuelve uno nuevo que hay que guardar.

### El stream: Server-Sent Events (`providers/sse.ts`)

La respuesta llega como SSE: bloques de líneas `event:` / `data:` separados por una línea en blanco. El parser está escrito a mano a propósito (son unas 40 líneas) y lo reutilizarás para entender el formato de Anthropic. Fíjate en el `buffer`: un evento puede llegar partido entre dos trozos de red.

### La traducción (`providers/openai/convert.ts`)

- `toResponsesInput`: nuestros `Message[]` → items de la Responses API.
- `ResponsesStreamMapper`: eventos de la API → `ProviderEvent`. Para las tool calls usa `response.output_item.done`, que trae los argumentos completos; el razonamiento se guarda entero en `providerData` (sin su `id`, porque con `store: false` no se puede referenciar).

`KYUBI_RECORD_SSE=archivo.sse` guarda la respuesta cruda: úsalo para grabar fixtures reales y añadir tests con ellas.

## Instala

No hay dependencias nuevas en este paso.

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `src/cli.ts` (cambios)

````diff
@@ -2,7 +2,7 @@
 // Entrypoint de kyubi: TUI por defecto, headless con -p.
 import { parseArgs } from 'node:util'
 
-const { values } = parseArgs({
+const { values, positionals } = parseArgs({
   args: Bun.argv.slice(2),
   options: {
     print: { type: 'string', short: 'p' },
@@ -15,6 +15,8 @@ const { values } = parseArgs({
 
 if (values.help) {
   console.log(`Uso: kyubi [opciones]
+       kyubi login <provider>
+       kyubi logout <provider>
 
   -p, --print <prompt>    Modo headless: ejecuta el prompt e imprime la respuesta
       --provider <id>     Provider a usar (por defecto: mock)
@@ -24,7 +26,22 @@ if (values.help) {
 }
 
 try {
-  if (values.print !== undefined) {
+  const [command, arg] = positionals
+  if (command === 'login') {
+    if (!arg) throw new Error('Uso: kyubi login <provider>')
+    const { loginProvider } = await import('./providers/index.ts')
+    await loginProvider(arg)
+    console.log(`Sesión iniciada en ${arg}`)
+  } else if (command === 'logout') {
+    if (!arg) throw new Error('Uso: kyubi logout <provider>')
+    const { removeCredential } = await import('./core/auth-store.ts')
+    const removed = await removeCredential(arg)
+    console.log(
+      removed ? `Sesión cerrada en ${arg}` : `No había sesión en ${arg}`,
+    )
+  } else if (command) {
+    throw new Error(`Comando desconocido: ${command}. Usa kyubi --help`)
+  } else if (values.print !== undefined) {
     const { runHeadless } = await import('./headless.ts')
     await runHeadless({
       prompt: values.print,
````

### `src/core/auth-store.ts` (nuevo)

````ts
// Credenciales guardadas en ~/.kyubi/auth.json (con permisos 600: solo tu usuario).
import { chmod, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { kyubiHome } from './paths.ts'

export type Credential =
  | {
      type: 'oauth'
      accessToken: string
      refreshToken: string
      expiresAt: number // epoch ms
      accountId?: string
    }
  | { type: 'api'; key: string }

type AuthFile = Record<string, Credential>

function authPath(): string {
  return join(kyubiHome(), 'auth.json')
}

async function readAll(): Promise<AuthFile> {
  const file = Bun.file(authPath())
  return (await file.exists()) ? await file.json() : {}
}

async function writeAll(data: AuthFile): Promise<void> {
  const path = authPath()
  await mkdir(dirname(path), { recursive: true })
  await Bun.write(path, JSON.stringify(data, null, 2))
  await chmod(path, 0o600)
}

export async function getCredential(
  provider: string,
): Promise<Credential | undefined> {
  return (await readAll())[provider]
}

export async function setCredential(provider: string, credential: Credential) {
  await writeAll({ ...(await readAll()), [provider]: credential })
}

export async function removeCredential(provider: string): Promise<boolean> {
  const data = await readAll()
  if (!(provider in data)) return false
  delete data[provider]
  await writeAll(data)
  return true
}
````

### `src/core/paths.ts` (nuevo)

````ts
// Rutas de kyubi. KYUBI_HOME permite usar otra carpeta (los tests la usan
// para no tocar tu ~/.kyubi real).
import { homedir } from 'node:os'
import { join } from 'node:path'

export function kyubiHome(): string {
  return process.env.KYUBI_HOME ?? join(homedir(), '.kyubi')
}
````

### `src/providers/index.ts` (archivo completo)

````ts
// Registro de providers: el resto del código pide un provider por su id.
import type { Provider } from '../core/provider.ts'
import { MockProvider } from './mock.ts'
import { OpenAIProvider } from './openai/index.ts'

export const providerIds = ['mock', 'openai'] as const

export function createProvider(id: string): Provider {
  switch (id) {
    case 'mock':
      return new MockProvider(undefined, 20)
    case 'openai':
      return new OpenAIProvider()
    default:
      throw new Error(
        `Provider desconocido: ${id}. Disponibles: ${providerIds.join(', ')}`,
      )
  }
}

// Login/logout por provider (`kyubi login openai`)
export async function loginProvider(id: string): Promise<void> {
  switch (id) {
    case 'openai': {
      const { login } = await import('./openai/auth.ts')
      return login()
    }
    default:
      throw new Error(`El provider "${id}" no tiene login`)
  }
}
````

### `src/providers/sse.ts` (nuevo)

````ts
// Parser de Server-Sent Events. Formato:
//   event: nombre        (opcional)
//   data: {...}          (una o varias líneas)
//   <línea en blanco>    → fin del evento
// Las líneas que empiezan por ":" son comentarios (keep-alive).
export type SSEEvent = { event?: string; data: string }

export async function* parseSSE(
  body: ReadableStream<Uint8Array>,
): AsyncIterable<SSEEvent> {
  const decoder = new TextDecoder()
  let buffer = ''
  for await (const chunk of body) {
    // Un evento puede llegar partido entre varios chunks: se acumula en buffer
    buffer += decoder.decode(chunk, { stream: true })
    buffer = buffer.replaceAll('\r\n', '\n')
    let end: number
    while ((end = buffer.indexOf('\n\n')) !== -1) {
      const event = parseEvent(buffer.slice(0, end))
      buffer = buffer.slice(end + 2)
      if (event) yield event
    }
  }
  const last = parseEvent(buffer + decoder.decode())
  if (last) yield last
}

function parseEvent(raw: string): SSEEvent | null {
  let event: string | undefined
  const data: string[] = []
  for (const line of raw.split('\n')) {
    if (!line || line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    // El espacio tras ":" es opcional y no forma parte del valor
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '')
    if (field === 'event') event = value
    else if (field === 'data') data.push(value)
  }
  return data.length ? { event, data: data.join('\n') } : null
}
````

### `src/providers/openai/auth.ts` (nuevo)

````ts
// Login con tu cuenta de ChatGPT (Plus/Pro), el mismo flujo OAuth que usa Codex CLI.
//
// OAuth 2.0 con PKCE, paso a paso:
// 1. Generamos un secreto aleatorio (code_verifier) y su hash (code_challenge).
// 2. Abrimos el navegador en la página de login de OpenAI con el challenge.
// 3. Tras el login, OpenAI redirige a http://localhost:1455/auth/callback?code=...
//    donde nuestro servidor local recoge el `code`.
// 4. Canjeamos code + verifier por tokens. Como solo nosotros conocemos el verifier,
//    nadie que intercepte el `code` puede canjearlo.
import {
  getCredential,
  setCredential,
  type Credential,
} from '../../core/auth-store.ts'
import { ProviderError } from '../../core/provider.ts'

const ISSUER = 'https://auth.openai.com'
const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann' // client id público de Codex CLI
const PORT = 1455 // el redirect registrado para ese client id usa este puerto
const REDIRECT_URI = `http://localhost:${PORT}/auth/callback`
export const AUTH_KEY = 'openai'

type OAuthCredential = Extract<Credential, { type: 'oauth' }>

type TokenResponse = {
  id_token?: string
  access_token: string
  refresh_token?: string
  expires_in?: number
}

export async function login(): Promise<void> {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)))
  const challenge = base64url(
    new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)),
    ),
  )
  const state = base64url(crypto.getRandomValues(new Uint8Array(16)))

  const url = new URL(`${ISSUER}/oauth/authorize`)
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    scope: 'openid profile email offline_access',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    id_token_add_organizations: 'true',
    codex_cli_simplified_flow: 'true',
    state,
    originator: 'codex_cli_rs',
  }).toString()

  const {
    promise: codePromise,
    resolve,
    reject,
  } = Promise.withResolvers<string>()
  const server = Bun.serve({
    port: PORT,
    hostname: '127.0.0.1',
    routes: {
      '/auth/callback': (req) => {
        const params = new URL(req.url).searchParams
        const code = params.get('code')
        if (params.get('state') !== state || !code) {
          reject(
            new Error('Respuesta de login inválida (state o code incorrecto)'),
          )
          return new Response('Login inválido', { status: 400 })
        }
        resolve(code)
        return new Response(
          '<h1>Login completado</h1><p>Ya puedes volver a la terminal.</p>',
          { headers: { 'content-type': 'text/html; charset=utf-8' } },
        )
      },
    },
    fetch: () => new Response('Not found', { status: 404 }),
  })

  console.log(`Abre esta URL para iniciar sesión:\n\n${url}\n`)
  openBrowser(url.toString())

  const timeout = setTimeout(
    () => reject(new Error('Tiempo de espera agotado (5 min)')),
    5 * 60_000,
  )
  try {
    const code = await codePromise
    const tokens = await tokenRequest(
      new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: REDIRECT_URI,
        client_id: CLIENT_ID,
        code_verifier: verifier,
      }),
    )
    await setCredential(AUTH_KEY, toCredential(tokens))
  } finally {
    clearTimeout(timeout)
    server.stop()
  }
}

// Devuelve un access token válido, refrescándolo si está a punto de caducar
export async function getAccessToken(force = false): Promise<OAuthCredential> {
  const credential = await getCredential(AUTH_KEY)
  if (credential?.type !== 'oauth') {
    throw new ProviderError(
      'No has iniciado sesión en OpenAI. Ejecuta: kyubi login openai',
      'auth',
      false,
    )
  }
  const expiresSoon = credential.expiresAt - Date.now() < 5 * 60_000
  if (!force && !expiresSoon) return credential

  const tokens = await tokenRequest(
    new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: credential.refreshToken,
      client_id: CLIENT_ID,
      scope: 'openid profile email',
    }),
  )
  // El refresh token rota: hay que guardar el nuevo
  const updated = toCredential(tokens, credential)
  await setCredential(AUTH_KEY, updated)
  return updated
}

async function tokenRequest(body: URLSearchParams): Promise<TokenResponse> {
  const res = await fetch(`${ISSUER}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  })
  if (!res.ok) {
    throw new ProviderError(
      `Error de OAuth (${res.status}): ${await res.text()}. Prueba: kyubi login openai`,
      'auth',
      false,
    )
  }
  return (await res.json()) as TokenResponse
}

function toCredential(
  tokens: TokenResponse,
  previous?: OAuthCredential,
): OAuthCredential {
  const claims = tokens.id_token ? decodeJwt(tokens.id_token) : {}
  const auth = claims['https://api.openai.com/auth'] as
    { chatgpt_account_id?: string } | undefined
  // Si no viene expires_in, se usa el `exp` del propio access token (es un JWT)
  const exp = decodeJwt(tokens.access_token).exp
  const expiresAt = tokens.expires_in
    ? Date.now() + tokens.expires_in * 1000
    : typeof exp === 'number'
      ? exp * 1000
      : Date.now() + 3600_000
  return {
    type: 'oauth',
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token ?? previous?.refreshToken ?? '',
    expiresAt,
    accountId: auth?.chatgpt_account_id ?? previous?.accountId,
  }
}

// Un JWT son tres partes en base64url separadas por puntos; la segunda son los claims.
// No verificamos la firma: solo leemos datos de un token que nos acaba de dar OpenAI.
export function decodeJwt(token: string): Record<string, unknown> {
  try {
    return JSON.parse(
      Buffer.from(token.split('.')[1] ?? '', 'base64url').toString(),
    )
  } catch {
    return {}
  }
}

function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url')
}

function openBrowser(url: string) {
  const command =
    process.platform === 'darwin'
      ? ['open', url]
      : process.platform === 'win32'
        ? ['cmd', '/c', 'start', '', url]
        : ['xdg-open', url]
  try {
    Bun.spawn(command, { stdout: 'ignore', stderr: 'ignore' })
  } catch {
    // Sin navegador (SSH...): el usuario copia la URL a mano
  }
}
````

### `src/providers/openai/convert.ts` (nuevo)

````ts
// Traducción entre el formato interno y la Responses API de OpenAI.
// Los tipos de la API viven solo aquí: el resto del harness no los conoce.
import type {
  ProviderEvent,
  StopReason,
  ToolSpec,
} from '../../core/provider.ts'
import type { Message } from '../../core/types.ts'

export const PROVIDER_DATA_KEY = 'openai'

// --- Tipos (simplificados) de la Responses API -------------------------------------

type ReasoningItem = {
  type: 'reasoning'
  summary: { type: 'summary_text'; text: string }[]
  encrypted_content?: string | null
}

export type ResponseInputItem =
  | {
      type: 'message'
      role: 'user'
      content: { type: 'input_text'; text: string }[]
    }
  | {
      type: 'message'
      role: 'assistant'
      content: { type: 'output_text'; text: string }[]
    }
  | { type: 'function_call'; call_id: string; name: string; arguments: string }
  | { type: 'function_call_output'; call_id: string; output: string }
  | ReasoningItem

type OutputItem =
  | (ReasoningItem & { id: string })
  | {
      type: 'function_call'
      id: string
      call_id: string
      name: string
      arguments: string
    }
  | { type: 'message'; id: string }

// Los eventos del stream tienen todos un `type`. Solo tipamos los que usamos;
// en el mapper se hace un cast según el `type`.
export type ResponsesStreamEvent = { type: string }

type DeltaEvent = { type: string; delta: string }
type ItemDoneEvent = { type: 'response.output_item.done'; item: OutputItem }
type CompletedEvent = {
  type: 'response.completed' | 'response.incomplete'
  response: {
    usage?: {
      input_tokens: number
      output_tokens: number
      input_tokens_details?: { cached_tokens?: number }
    }
    incomplete_details?: { reason?: string } | null
  }
}
type FailedEvent = {
  type: 'response.failed'
  response: { error?: { message?: string } }
}
type ErrorEvent = { type: 'error'; message?: string; code?: string }

// --- Mensajes internos → input de la API -------------------------------------------

export function toResponsesInput(messages: Message[]): ResponseInputItem[] {
  const input: ResponseInputItem[] = []
  for (const message of messages) {
    for (const block of message.content) {
      switch (block.type) {
        case 'text':
          if (message.role === 'user') {
            input.push({
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: block.text }],
            })
          } else {
            input.push({
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: block.text }],
            })
          }
          break
        case 'thinking':
          // Solo se reenvía el razonamiento que generó este mismo provider
          if (block.providerData?.provider === PROVIDER_DATA_KEY) {
            input.push(block.providerData.data as ReasoningItem)
          }
          break
        case 'tool_use':
          input.push({
            type: 'function_call',
            call_id: block.id,
            name: block.name,
            arguments: JSON.stringify(block.input),
          })
          break
        case 'tool_result':
          input.push({
            type: 'function_call_output',
            call_id: block.toolUseId,
            output: block.content,
          })
          break
      }
    }
  }
  return input
}

export function toResponsesTools(tools: ToolSpec[]) {
  return tools.map((tool) => ({
    type: 'function' as const,
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
    strict: false,
  }))
}

// --- Eventos de la API → ProviderEvent ---------------------------------------------

// Tiene estado: recuerda si hubo tool calls para decidir el stopReason al final
export class ResponsesStreamMapper {
  private sawToolCall = false

  map(event: ResponsesStreamEvent): ProviderEvent[] {
    switch (event.type) {
      case 'response.output_text.delta':
        return [{ type: 'text_delta', text: (event as DeltaEvent).delta }]

      case 'response.reasoning_summary_text.delta':
        return [{ type: 'thinking_delta', text: (event as DeltaEvent).delta }]

      case 'response.reasoning_summary_part.done':
        // Separa los párrafos del resumen de razonamiento
        return [{ type: 'thinking_delta', text: '\n\n' }]

      case 'response.output_item.done': {
        const { item } = event as ItemDoneEvent
        if (item.type === 'function_call') {
          this.sawToolCall = true
          const input = parseArguments(item.arguments)
          return [
            { type: 'tool_use', id: item.call_id, name: item.name, input },
          ]
        }
        if (item.type === 'reasoning') {
          // Se guarda el item entero, sin id (con store=false no se puede referenciar)
          const { id: _, ...reasoning } = item
          return [
            {
              type: 'thinking_end',
              providerData: { provider: PROVIDER_DATA_KEY, data: reasoning },
            },
          ]
        }
        return []
      }

      case 'response.completed':
      case 'response.incomplete': {
        const { response } = event as CompletedEvent
        const events: ProviderEvent[] = []
        if (response.usage) {
          events.push({
            type: 'usage',
            usage: {
              inputTokens: response.usage.input_tokens,
              outputTokens: response.usage.output_tokens,
              cachedTokens:
                response.usage.input_tokens_details?.cached_tokens ?? 0,
            },
          })
        }
        let stopReason: StopReason = this.sawToolCall ? 'tool_use' : 'end_turn'
        if (response.incomplete_details?.reason === 'max_output_tokens') {
          stopReason = 'max_tokens'
        }
        events.push({ type: 'done', stopReason })
        return events
      }

      case 'response.failed': {
        const { response } = event as FailedEvent
        throw new Error(
          response.error?.message ?? 'La respuesta de OpenAI ha fallado',
        )
      }

      case 'error': {
        const error = event as ErrorEvent
        throw new Error(
          error.message ?? error.code ?? 'Error en el stream de OpenAI',
        )
      }

      default:
        return [] // el resto de eventos no nos interesan
    }
  }
}

// Si el modelo genera JSON inválido, se pasa el string tal cual: la validación
// de la tool devolverá un error legible y el modelo podrá corregirse
function parseArguments(args: string): unknown {
  try {
    return JSON.parse(args || '{}')
  } catch {
    return args
  }
}
````

### `src/providers/openai/index.ts` (nuevo)

````ts
// Provider de OpenAI usando la suscripción de ChatGPT (backend de Codex).
import type {
  ModelInfo,
  Provider,
  ProviderEvent,
  StreamRequest,
} from '../../core/provider.ts'
import { ProviderError } from '../../core/provider.ts'
import { parseSSE } from '../sse.ts'
import { getAccessToken } from './auth.ts'
import {
  ResponsesStreamMapper,
  toResponsesInput,
  toResponsesTools,
  type ResponsesStreamEvent,
} from './convert.ts'

const ENDPOINT = 'https://chatgpt.com/backend-api/codex/responses'

// Los nombres cambian con el tiempo: revisa los que ofrece Codex CLI (/model)
// y añade o quita aquí. Con --model puedes usar cualquier otro id.
const MODELS: ModelInfo[] = [
  {
    id: 'gpt-5.2-codex',
    name: 'GPT-5.2 Codex',
    contextWindow: 272_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
  },
  {
    id: 'gpt-5.2',
    name: 'GPT-5.2',
    contextWindow: 272_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
  },
  {
    id: 'gpt-5.1-codex-mini',
    name: 'GPT-5.1 Codex Mini',
    contextWindow: 272_000,
    maxOutputTokens: 128_000,
    supportsThinking: true,
  },
]

export class OpenAIProvider implements Provider {
  readonly id = 'openai'

  models(): ModelInfo[] {
    return MODELS
  }

  async *stream(
    req: StreamRequest,
    signal: AbortSignal,
  ): AsyncIterable<ProviderEvent> {
    const body = JSON.stringify({
      model: req.model,
      instructions: req.system,
      input: toResponsesInput(req.messages),
      tools: toResponsesTools(req.tools),
      tool_choice: 'auto',
      parallel_tool_calls: true,
      reasoning: { effort: 'medium', summary: 'auto' },
      store: false, // el backend de ChatGPT no guarda conversaciones: mandamos todo cada vez
      stream: true,
      include: ['reasoning.encrypted_content'],
      prompt_cache_key: req.sessionId, // misma clave → reutiliza la caché de prompts
    })

    let res = await this.post(
      body,
      await getAccessToken(),
      req.sessionId,
      signal,
    )
    if (res.status === 401) {
      // Token revocado o caducado antes de tiempo: refrescar y reintentar una vez
      res = await this.post(
        body,
        await getAccessToken(true),
        req.sessionId,
        signal,
      )
    }
    if (!res.ok || !res.body)
      throw toProviderError(res.status, await res.text())

    let stream = res.body
    // KYUBI_RECORD_SSE=archivo.sse guarda la respuesta cruda (útil para crear fixtures)
    const recordPath = process.env.KYUBI_RECORD_SSE
    if (recordPath) {
      const [forUs, forFile] = stream.tee()
      stream = forUs
      void Bun.write(recordPath, new Response(forFile))
    }

    const mapper = new ResponsesStreamMapper()
    for await (const sse of parseSSE(stream)) {
      if (sse.data === '[DONE]') break
      yield* mapper.map(JSON.parse(sse.data) as ResponsesStreamEvent)
    }
  }

  private async post(
    body: string,
    auth: { accessToken: string; accountId?: string },
    sessionId: string | undefined,
    signal: AbortSignal,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${auth.accessToken}`,
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'openai-beta': 'responses=experimental',
      originator: 'codex_cli_rs',
    }
    if (auth.accountId) headers['chatgpt-account-id'] = auth.accountId
    if (sessionId) headers.session_id = sessionId
    try {
      return await fetch(ENDPOINT, { method: 'POST', headers, body, signal })
    } catch (error) {
      if (signal.aborted) throw error
      throw new ProviderError(`Error de red: ${error}`, 'network', true)
    }
  }
}

function toProviderError(status: number, body: string): ProviderError {
  const message = `OpenAI respondió ${status}: ${body.slice(0, 500)}`
  if (status === 401 || status === 403)
    return new ProviderError(message, 'auth', false)
  if (status === 429) {
    // Límite de uso del plan: no sirve reintentar en unos segundos
    const usageLimit = body.includes('usage_limit')
    return new ProviderError(message, 'rate_limit', !usageLimit)
  }
  if (status >= 500) return new ProviderError(message, 'overloaded', true)
  return new ProviderError(message, 'bad_request', false)
}
````

### `src/providers/sse.test.ts` (nuevo)

````ts
import { expect, test } from 'bun:test'
import { parseSSE } from './sse.ts'

// Crea un stream que entrega el texto en los trozos indicados
function streamOf(...parts: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part))
      controller.close()
    },
  })
}

test('parsea eventos con nombre y datos', async () => {
  const events = await Array.fromAsync(
    parseSSE(streamOf('event: a\ndata: {"x":1}\n\nevent: b\ndata: 2\n\n')),
  )
  expect(events).toEqual([
    { event: 'a', data: '{"x":1}' },
    { event: 'b', data: '2' },
  ])
})

test('soporta eventos partidos entre chunks y \\r\\n', async () => {
  const events = await Array.fromAsync(
    parseSSE(streamOf('data: hol', 'a\r\n', '\r\ndata: adi', 'os\n\n')),
  )
  expect(events).toEqual([{ data: 'hola' }, { data: 'adios' }])
})

test('ignora comentarios y une varias líneas de data', async () => {
  const events = await Array.fromAsync(
    parseSSE(streamOf(': keep-alive\n\ndata: a\ndata: b\n\n')),
  )
  expect(events).toEqual([{ data: 'a\nb' }])
})

test('devuelve el último evento aunque no termine en línea en blanco', async () => {
  const events = await Array.fromAsync(parseSSE(streamOf('data: fin')))
  expect(events).toEqual([{ data: 'fin' }])
})
````

### `src/providers/openai/convert.test.ts` (nuevo)

````ts
import { expect, test } from 'bun:test'
import type { ProviderEvent } from '../../core/provider.ts'
import type { Message } from '../../core/types.ts'
import { parseSSE } from '../sse.ts'
import { ResponsesStreamMapper, toResponsesInput } from './convert.ts'

test('convierte una conversación con tools al input de la Responses API', () => {
  const messages: Message[] = [
    {
      id: '1',
      role: 'user',
      content: [{ type: 'text', text: 'lee package.json' }],
    },
    {
      id: '2',
      role: 'assistant',
      content: [
        {
          type: 'thinking',
          text: 'pienso',
          providerData: {
            provider: 'openai',
            data: { type: 'reasoning', summary: [], encrypted_content: 'x' },
          },
        },
        {
          type: 'thinking',
          text: 'de otro provider',
          providerData: { provider: 'otro', data: 1 },
        },
        { type: 'text', text: 'voy' },
        {
          type: 'tool_use',
          id: 'call_1',
          name: 'read',
          input: { path: 'package.json' },
        },
      ],
    },
    {
      id: '3',
      role: 'user',
      content: [{ type: 'tool_result', toolUseId: 'call_1', content: '{}' }],
    },
  ]
  expect(toResponsesInput(messages)).toEqual([
    {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: 'lee package.json' }],
    },
    { type: 'reasoning', summary: [], encrypted_content: 'x' },
    {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'voy' }],
    },
    {
      type: 'function_call',
      call_id: 'call_1',
      name: 'read',
      arguments: '{"path":"package.json"}',
    },
    { type: 'function_call_output', call_id: 'call_1', output: '{}' },
  ])
})

test('traduce un stream real grabado a ProviderEvents', async () => {
  const file = Bun.file(new URL('./fixtures/tool-call.sse', import.meta.url))
  const mapper = new ResponsesStreamMapper()
  const events: ProviderEvent[] = []
  for await (const sse of parseSSE(file.stream())) {
    events.push(...mapper.map(JSON.parse(sse.data)))
  }
  expect(events).toEqual([
    { type: 'thinking_delta', text: 'Necesito leer ' },
    { type: 'thinking_delta', text: 'el archivo.' },
    {
      type: 'thinking_end',
      providerData: {
        provider: 'openai',
        data: {
          type: 'reasoning',
          summary: [
            { type: 'summary_text', text: 'Necesito leer el archivo.' },
          ],
          encrypted_content: 'gAAAA-cifrado',
        },
      },
    },
    { type: 'text_delta', text: 'Voy a ' },
    { type: 'text_delta', text: 'leerlo.' },
    {
      type: 'tool_use',
      id: 'call_abc',
      name: 'read',
      input: { path: 'package.json' },
    },
    {
      type: 'usage',
      usage: { inputTokens: 1200, outputTokens: 45, cachedTokens: 1024 },
    },
    { type: 'done', stopReason: 'tool_use' },
  ])
})

test('un evento de error del stream lanza una excepción', () => {
  const mapper = new ResponsesStreamMapper()
  expect(() => mapper.map({ type: 'error', message: 'boom' } as never)).toThrow(
    'boom',
  )
})
````

### `src/providers/openai/fixtures/tool-call.sse` (nuevo)

````text
event: response.created
data: {"type":"response.created","response":{"id":"resp_1","status":"in_progress"}}

event: response.output_item.added
data: {"type":"response.output_item.added","output_index":0,"item":{"id":"rs_1","type":"reasoning","summary":[]}}

event: response.reasoning_summary_text.delta
data: {"type":"response.reasoning_summary_text.delta","item_id":"rs_1","output_index":0,"summary_index":0,"delta":"Necesito leer "}

event: response.reasoning_summary_text.delta
data: {"type":"response.reasoning_summary_text.delta","item_id":"rs_1","output_index":0,"summary_index":0,"delta":"el archivo."}

event: response.output_item.done
data: {"type":"response.output_item.done","output_index":0,"item":{"id":"rs_1","type":"reasoning","summary":[{"type":"summary_text","text":"Necesito leer el archivo."}],"encrypted_content":"gAAAA-cifrado"}}

event: response.output_item.added
data: {"type":"response.output_item.added","output_index":1,"item":{"id":"msg_1","type":"message","role":"assistant","content":[]}}

event: response.output_text.delta
data: {"type":"response.output_text.delta","item_id":"msg_1","output_index":1,"content_index":0,"delta":"Voy a "}

event: response.output_text.delta
data: {"type":"response.output_text.delta","item_id":"msg_1","output_index":1,"content_index":0,"delta":"leerlo."}

event: response.output_item.done
data: {"type":"response.output_item.done","output_index":1,"item":{"id":"msg_1","type":"message","role":"assistant","content":[{"type":"output_text","text":"Voy a leerlo."}]}}

event: response.output_item.added
data: {"type":"response.output_item.added","output_index":2,"item":{"id":"fc_1","type":"function_call","call_id":"call_abc","name":"read","arguments":""}}

event: response.function_call_arguments.delta
data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","output_index":2,"delta":"{\"path\":"}

event: response.function_call_arguments.delta
data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","output_index":2,"delta":"\"package.json\"}"}

event: response.output_item.done
data: {"type":"response.output_item.done","output_index":2,"item":{"id":"fc_1","type":"function_call","call_id":"call_abc","name":"read","arguments":"{\"path\":\"package.json\"}"}}

event: response.completed
data: {"type":"response.completed","response":{"id":"resp_1","status":"completed","usage":{"input_tokens":1200,"input_tokens_details":{"cached_tokens":1024},"output_tokens":45}}}

````

## Comprueba

```bash
bun test                                    # 25 tests (SSE y conversión con una fixture)
bun src/cli.ts login openai                 # abre el navegador
bun src/cli.ts -p "cuánto es 2+2" --provider openai
```

## Para entender (y trampas)

- **Esta parte no la he podido probar contra el servidor real** (no tengo tu cuenta). La fixture `tool-call.sse` es sintética, construida con el formato documentado de la Responses API. Si algo falla, graba una respuesta real con `KYUBI_RECORD_SSE` y compárala.
- **Los nombres de modelo cambian**: revisa los que ofrece Codex CLI (`/model`) y ajusta `MODELS` en `providers/openai/index.ts`. Con `--model` puedes usar cualquier id.
- Durante un tiempo el backend de Codex validó que el campo `instructions` fuera el prompt oficial de Codex. Si recibes un 400 que menciona `instructions`, mira cómo lo resuelve opencode: envía el prompt de Codex en `instructions` y el tuyo como un mensaje inicial con rol `developer`.
- Revisa los términos de uso vigentes de OpenAI sobre usar la suscripción desde herramientas de terceros.
- Si en algún momento quieres usar el SDK `openai` en vez de `fetch`, el cambio queda contenido en `providers/openai/`.

---

[← Paso 5](05-agent-loop.md) · [Índice](../ROADMAP.md) · [Paso 7 →](07-usage.md)
