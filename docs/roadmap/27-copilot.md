[← Paso 26](26-anthropic-api.md) · [Índice](../ROADMAP.md) · [Paso 28 →](28-codex-sdk.md)

# Paso 27 — GitHub Copilot

*Fase G — Más providers*

**Objetivo**: usar tu suscripción de GitHub Copilot, que da acceso a varios modelos (GPT, Claude, Gemini...) según tu plan, con **tu** loop.

### El login: OAuth "device flow" (`providers/copilot/auth.ts`)

Es otro tipo de OAuth, distinto del PKCE del paso 6, pensado para aplicaciones que no pueden recibir una redirección del navegador:

1. kyubi pide a GitHub un `device_code` y un `user_code`.
2. Tú abres `github.com/login/device` e introduces el `user_code`.
3. Mientras, kyubi pregunta a GitHub cada `interval` segundos si ya lo has aprobado. `authorization_pending` significa "todavía no"; `slow_down`, que hay que esperar 5 segundos más entre preguntas.
4. GitHub devuelve un token de GitHub. **No sirve para el chat**: se cambia por un token de Copilot (`copilot_internal/v2/token`) que caduca cada pocos minutos. El de GitHub se guarda como `refreshToken` para pedir uno nuevo cuando haga falta.

### La API: Chat Completions (`providers/copilot/convert.ts`)

Es el formato "clásico" de OpenAI, que muchos servicios imitan (Ollama, OpenRouter, Groq...), así que este provider es una buena plantilla para añadir otros. Es el **tercer formato** que traduce el harness; compáralo con los de los pasos 6 y 26:

- el system prompt es un mensaje más, el primero;
- cada `tool_result` es un mensaje propio con `role: "tool"`;
- los argumentos de las tools van como string JSON;
- no hay bloques de thinking: se descartan.

En el stream, los tool calls llegan a trozos identificados por `index`: el primer trozo trae el id y el nombre, y los siguientes van añadiendo partes de los argumentos. `ChatStreamMapper` los acumula y los emite completos al final, salvo que `finish_reason` sea `length` (el JSON podría estar cortado).

### Las cabeceras

Copilot solo responde a clientes que se identifican como un editor conocido (`EDITOR_HEADERS`). `x-initiator` vale `user` cuando la petición la origina tu mensaje y `agent` cuando sigue a una tool, como hace el plugin oficial.

## Instala

No hay dependencias nuevas en este paso.

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `src/providers/index.ts` (cambios)

````diff
@@ -2,10 +2,17 @@
 import type { Provider } from '../core/provider.ts'
 import { AnthropicProvider } from './anthropic/index.ts'
 import { ClaudeSdkProvider } from './claude-sdk.ts'
+import { CopilotProvider } from './copilot/index.ts'
 import { MockProvider } from './mock.ts'
 import { OpenAIProvider } from './openai/index.ts'
 
-export const providerIds = ['mock', 'openai', 'claude', 'anthropic'] as const
+export const providerIds = [
+  'mock',
+  'openai',
+  'claude',
+  'anthropic',
+  'copilot',
+] as const
 
 export function createProvider(id: string): Provider {
   switch (id) {
@@ -17,6 +24,8 @@ export function createProvider(id: string): Provider {
       return new ClaudeSdkProvider()
     case 'anthropic':
       return new AnthropicProvider()
+    case 'copilot':
+      return new CopilotProvider()
     default:
       throw new Error(
         `Provider desconocido: ${id}. Disponibles: ${providerIds.join(', ')}`,
@@ -38,6 +47,15 @@ export async function loginProvider(
       const { login } = await import('./anthropic/index.ts')
       return login(print)
     }
+    case 'copilot': {
+      const { login } = await import('./copilot/auth.ts')
+      const { listModels } = await import('./copilot/index.ts')
+      await login(print)
+      const models = await listModels()
+      if (models.length)
+        print(`Modelos disponibles en tu plan:\n  ${models.join('\n  ')}`)
+      return
+    }
     case 'claude':
       // El Agent SDK usa las credenciales de Claude Code
       print(
````

### `src/providers/copilot/auth.ts` (nuevo)

````ts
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
  copilot: process.env.KYUBI_COPILOT_API_URL ?? 'https://api.githubcopilot.com',
})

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
export async function getCopilotToken(): Promise<OAuthCredential> {
  const credential = await getCredential(AUTH_KEY)
  if (credential?.type !== 'oauth') {
    throw new ProviderError(
      'No has iniciado sesión en Copilot. Ejecuta: kyubi login copilot',
      'auth',
      false,
    )
  }
  if (credential.expiresAt - Date.now() > 60_000) return credential
  const renewed = await exchange(credential.refreshToken)
  await setCredential(AUTH_KEY, renewed)
  return renewed
}

// Token de GitHub → token de Copilot
async function exchange(githubToken: string): Promise<OAuthCredential> {
  const res = await fetch(
    `${endpoints().githubApi}/copilot_internal/v2/token`,
    {
      headers: {
        ...EDITOR_HEADERS,
        accept: 'application/json',
        authorization: `Bearer ${githubToken}`,
      },
    },
  )
  if (!res.ok) {
    throw new ProviderError(
      `GitHub no ha dado un token de Copilot (${res.status}): ${await res.text()}. ¿Tienes una suscripción de Copilot activa?`,
      'auth',
      false,
    )
  }
  const data = (await res.json()) as { token: string; expires_at: number }
  return {
    type: 'oauth',
    accessToken: data.token,
    refreshToken: githubToken,
    expiresAt: data.expires_at * 1000,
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
````

### `src/providers/copilot/convert.ts` (nuevo)

````ts
// Traducción entre el formato interno y la Chat Completions API (el formato
// "clásico" de OpenAI, que Copilot y muchos otros servicios imitan).
// Es el tercer formato que traduce el harness: compáralo con openai/ y anthropic/.
import type {
  ProviderEvent,
  StopReason,
  ToolSpec,
} from '../../core/provider.ts'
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
export function toChatMessages(
  system: string,
  messages: Message[],
): ChatMessage[] {
  const result: ChatMessage[] = [{ role: 'system', content: system }]
  for (const message of messages) {
    const texts: string[] = []
    const toolCalls: ToolCall[] = []
    for (const block of message.content) {
      if (block.type === 'text') texts.push(block.text)
      else if (block.type === 'tool_use') {
        toolCalls.push({
          id: block.id,
          type: 'function',
          function: {
            name: block.name,
            arguments: JSON.stringify(block.input),
          },
        })
      } else if (block.type === 'tool_result') {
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
  return result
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
    const events: ProviderEvent[] = []
    // Con "length" el JSON de los argumentos puede estar cortado: no se ejecuta nada
    const truncated = this.finish === 'length'
    if (!truncated) {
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
    const stopReason: StopReason = truncated
      ? 'max_tokens'
      : this.calls.size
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
````

### `src/providers/copilot/index.ts` (nuevo)

````ts
// Provider de GitHub Copilot: varios modelos (GPT, Claude, Gemini...) con tu
// suscripción de Copilot, a través de su API compatible con Chat Completions.
//
// Ojo: no es una API pública documentada. Las cabeceras imitan al plugin oficial
// de VS Code (ver EDITOR_HEADERS) y pueden dejar de funcionar si GitHub las cambia.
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
// con --model puedes usar cualquier otro id.
const MODELS: ModelInfo[] = [
  {
    id: 'gpt-4.1',
    name: 'GPT-4.1',
    contextWindow: 128_000,
    maxOutputTokens: 16_000,
  },
  {
    id: 'gpt-5-mini',
    name: 'GPT-5 mini',
    contextWindow: 128_000,
    maxOutputTokens: 64_000,
  },
  {
    id: 'claude-sonnet-4.5',
    name: 'Claude Sonnet 4.5',
    contextWindow: 128_000,
    maxOutputTokens: 16_000,
  },
]

export class CopilotProvider implements Provider {
  readonly id = 'copilot'

  models(): ModelInfo[] {
    return MODELS
  }

  async *stream(
    req: StreamRequest,
    signal: AbortSignal,
  ): AsyncIterable<ProviderEvent> {
    const messages = toChatMessages(req.system, req.messages)
    const body = JSON.stringify({
      model: req.model,
      messages,
      tools: req.tools.length ? toChatTools(req.tools) : undefined,
      stream: true,
      stream_options: { include_usage: true }, // para recibir los tokens usados
    })
    // "agent" si la petición sigue a una tool (no la ha escrito el usuario)
    const last = messages.at(-1)
    const initiator =
      last?.role === 'tool' || last?.role === 'assistant' ? 'agent' : 'user'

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
    for await (const sse of parseSSE(res.body)) {
      if (sse.data === '[DONE]') break
      yield* mapper.map(JSON.parse(sse.data))
    }
    yield* mapper.end()
  }
}

// Los modelos que permite tu plan (se muestra al hacer login)
export async function listModels(): Promise<string[]> {
  const { accessToken } = await getCopilotToken()
  const res = await fetch(`${endpoints().copilot}/models`, {
    headers: { ...EDITOR_HEADERS, authorization: `Bearer ${accessToken}` },
  })
  if (!res.ok) return []
  const data = (await res.json()) as {
    data: {
      id: string
      model_picker_enabled?: boolean
      capabilities?: { type?: string }
    }[]
  }
  return data.data
    .filter(
      (m) => m.model_picker_enabled && m.capabilities?.type !== 'embeddings',
    )
    .map((m) => m.id)
}

function toProviderError(status: number, body: string): ProviderError {
  const message = `Copilot respondió ${status}: ${body.slice(0, 500)}`
  if (status === 401 || status === 403)
    return new ProviderError(message, 'auth', false)
  if (status === 429) return new ProviderError(message, 'rate_limit', true)
  if (status >= 500) return new ProviderError(message, 'overloaded', true)
  return new ProviderError(message, 'bad_request', false)
}
````

### `src/providers/copilot/copilot.test.ts` (nuevo)

````ts
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { getCredential } from '../../core/auth-store.ts'
import { Agent } from '../../core/agent.ts'
import { ToolRegistry } from '../../core/tools.ts'
import { echoTool } from '../../tools/echo.ts'
import { login } from './auth.ts'
import { toChatMessages } from './convert.ts'
import { CopilotProvider, listModels } from './index.ts'

// Un servidor local hace de github.com, api.github.com y api.githubcopilot.com
let polls = 0
const chatRequests: {
  headers: Headers
  body: { messages: unknown[]; tools?: unknown[] }
}[] = []
const sse = (chunks: object[]) =>
  chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') +
  'data: [DONE]\n\n'

const server = Bun.serve({
  port: 0,
  routes: {
    '/login/device/code': () =>
      Response.json({
        device_code: 'dev123',
        user_code: 'ABCD-1234',
        verification_uri: 'https://github.com/login/device',
        expires_in: 60,
        interval: 0,
      }),
    '/login/oauth/access_token': () =>
      // La primera vez el usuario todavía no lo ha aprobado
      Response.json(
        ++polls === 1
          ? { error: 'authorization_pending' }
          : { access_token: 'gho_github' },
      ),
    '/copilot_internal/v2/token': (req) =>
      req.headers.get('authorization') === 'Bearer gho_github'
        ? Response.json({
            token: 'copilot_tok',
            expires_at: Math.floor(Date.now() / 1000) + 1800,
          })
        : new Response('no', { status: 401 }),
    '/models': () =>
      Response.json({
        data: [
          {
            id: 'gpt-4.1',
            model_picker_enabled: true,
            capabilities: { type: 'chat' },
          },
          {
            id: 'text-embedding-3-small',
            model_picker_enabled: false,
            capabilities: { type: 'embeddings' },
          },
        ],
      }),
    '/chat/completions': async (req) => {
      const body = (await req.json()) as (typeof chatRequests)[number]['body']
      chatRequests.push({ headers: req.headers, body })
      const first = chatRequests.length === 1
      const chunks = first
        ? [
            { choices: [{ delta: { content: 'Uso echo. ' } }] },
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_1',
                        function: { name: 'echo', arguments: '{"te' },
                      },
                    ],
                  },
                },
              ],
            },
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 0, function: { arguments: 'xt":"hola"}' } },
                    ],
                  },
                  finish_reason: 'tool_calls',
                },
              ],
            },
            {
              choices: [],
              usage: {
                prompt_tokens: 50,
                completion_tokens: 10,
                prompt_tokens_details: { cached_tokens: 20 },
              },
            },
          ]
        : [
            {
              choices: [
                { delta: { content: 'Dijo hola' }, finish_reason: 'stop' },
              ],
            },
          ]
      return new Response(sse(chunks), {
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  },
})

beforeAll(() => {
  const url = server.url.origin
  process.env.KYUBI_COPILOT_GITHUB_URL = url
  process.env.KYUBI_COPILOT_GITHUB_API_URL = url
  process.env.KYUBI_COPILOT_API_URL = url
})
afterAll(() => {
  server.stop()
  delete process.env.KYUBI_COPILOT_GITHUB_URL
  delete process.env.KYUBI_COPILOT_GITHUB_API_URL
  delete process.env.KYUBI_COPILOT_API_URL
})

test('device flow: muestra el código, espera la aprobación y guarda los tokens', async () => {
  const printed: string[] = []
  await login((text) => printed.push(text))
  expect(printed[0]).toContain('ABCD-1234')
  expect(polls).toBe(2)
  expect(await getCredential('copilot')).toMatchObject({
    type: 'oauth',
    accessToken: 'copilot_tok',
    refreshToken: 'gho_github',
  })
  expect(await listModels()).toEqual(['gpt-4.1'])
})

test('el agent loop funciona con Chat Completions (tool call a trozos)', async () => {
  const agent = new Agent({
    provider: new CopilotProvider(),
    model: 'gpt-4.1',
    tools: new ToolRegistry([echoTool]),
    system: 'sistema',
    cwd: '.',
  })
  const events = await Array.fromAsync(
    agent.run('di hola', new AbortController().signal),
  )
  expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'completed' })
  expect(agent.messages[1]!.content).toEqual([
    { type: 'text', text: 'Uso echo. ' },
    { type: 'tool_use', id: 'call_1', name: 'echo', input: { text: 'hola' } },
  ])
  expect(agent.messages.at(-1)!.content).toEqual([
    { type: 'text', text: 'Dijo hola' },
  ])
  expect(events.find((e) => e.type === 'usage')).toMatchObject({
    usage: { inputTokens: 50, outputTokens: 10, cachedTokens: 20 },
  })

  // Cabeceras de editor y "x-initiator": user en la primera, agent tras una tool
  expect(chatRequests[0]!.headers.get('copilot-integration-id')).toBe(
    'vscode-chat',
  )
  expect(chatRequests[0]!.headers.get('authorization')).toBe(
    'Bearer copilot_tok',
  )
  expect(chatRequests[0]!.headers.get('x-initiator')).toBe('user')
  expect(chatRequests[1]!.headers.get('x-initiator')).toBe('agent')
  expect(chatRequests[1]!.body.messages).toEqual([
    { role: 'system', content: 'sistema' },
    { role: 'user', content: 'di hola' },
    {
      role: 'assistant',
      content: 'Uso echo. ',
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'echo', arguments: '{"text":"hola"}' },
        },
      ],
    },
    { role: 'tool', tool_call_id: 'call_1', content: 'hola' },
  ])
})

test('toChatMessages descarta el thinking y pone los mensajes en cola tras los tool_result', () => {
  expect(
    toChatMessages('s', [
      {
        id: '1',
        role: 'assistant',
        content: [{ type: 'thinking', text: 'x' }],
      },
      {
        id: '2',
        role: 'user',
        content: [
          { type: 'tool_result', toolUseId: 't', content: 'r' },
          { type: 'text', text: 'y además' },
        ],
      },
    ]),
  ).toEqual([
    { role: 'system', content: 's' },
    { role: 'tool', tool_call_id: 't', content: 'r' },
    { role: 'user', content: 'y además' },
  ])
})
````

## Comprueba

```bash
bun test                                   # 196 tests: login, token y chat contra un GitHub simulado
bun src/cli.ts login copilot               # te muestra un código y la lista de modelos de tu plan
bun src/cli.ts -p "lee package.json y resume el proyecto" --provider copilot --model gpt-4.1
```

## Para entender (y trampas)

- **No es una API pública documentada.** Las URLs y cabeceras son las que usan opencode y otros clientes (sacadas de su código) y pueden cambiar. Si recibes 400 o 403, compara `EDITOR_HEADERS` con las versiones actuales del plugin de VS Code.
- Revisa los términos de GitHub Copilot sobre usarlo desde clientes de terceros.
- **No lo he probado contra GitHub real**, solo contra el servidor simulado del test, que reproduce los mismos endpoints.
- Algunos modelos de Copilot (los `*-codex`, por ejemplo) solo funcionan con la Responses API y no con Chat Completions. Si un modelo responde que no admite `/chat/completions`, reutilizar `providers/openai/convert.ts` contra `${endpoints().copilot}/responses` es una buena extensión.
- Con Copilot Enterprise las URLs cambian (`api.<tu-dominio>`): ajústalas con las variables `KYUBI_COPILOT_*`.

---

[← Paso 26](26-anthropic-api.md) · [Índice](../ROADMAP.md) · [Paso 28 →](28-codex-sdk.md)
