import { afterAll, beforeAll, expect, test } from 'bun:test'
import { refreshModels } from '../../core/model-cache.ts'
import { getCredential, setCredential } from '../../core/auth-store.ts'
import { Agent } from '../../core/agent.ts'
import { ToolRegistry } from '../../core/tools.ts'
import { echoTool } from '../../tools/echo.ts'
import { getCopilotToken, login } from './auth.ts'
import { ChatStreamMapper, toChatMessages } from './convert.ts'
import { CopilotProvider } from './index.ts'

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
      req.headers.get('authorization') === 'token gho_github'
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
            id: 'gpt-6-sol',
            model_picker_enabled: true,
            capabilities: { type: 'chat' },
            supported_endpoints: ['/responses'],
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
  const models = await new CopilotProvider().fetchModels(
    AbortSignal.timeout(2000),
  )
  expect(models.map((m) => [m.id, m.api])).toEqual([
    ['gpt-4.1', 'chat'],
    ['gpt-6-sol', 'responses'],
  ])
})

test('el agent loop funciona con Chat Completions (tool call a trozos)', async () => {
  const agent = new Agent({
    provider: new CopilotProvider(),
    model: 'claude-sonnet-5.6',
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

const toolCall = (args: string, finish_reason?: string) => ({
  choices: [
    {
      delta: {
        tool_calls: [
          { index: 0, id: 'c', function: { name: 'echo', arguments: args } },
        ],
      },
      finish_reason,
    },
  ],
})

test('con content_filter no se ejecuta ninguna tool', () => {
  const mapper = new ChatStreamMapper()
  mapper.map(toolCall('{}', 'content_filter'))
  expect(mapper.end().filter((e) => e.type === 'tool_use')).toEqual([])
})

test('un stream cortado sin finish_reason es un error reintentable', () => {
  const mapper = new ChatStreamMapper()
  mapper.map(toolCall('{"te'))
  expect(() => mapper.end()).toThrow(
    expect.objectContaining({ kind: 'network', retryable: true }),
  )
})

test('un error a mitad del stream no se ignora', () => {
  const mapper = new ChatStreamMapper()
  expect(() => mapper.map({ error: { message: 'boom' } })).toThrow('boom')
})

test('el historial nunca termina en un turno del asistente', () => {
  const result = toChatMessages('s', [
    { id: '1', role: 'user', content: [{ type: 'text', text: 'resumen' }] },
    { id: '2', role: 'assistant', content: [{ type: 'text', text: 'Vale.' }] },
  ])
  expect(result.at(-1)).toEqual({ role: 'user', content: 'Continúa.' })
})

test('un input de tool mal formado se envía como objeto vacío', () => {
  const result = toChatMessages('s', [
    {
      id: '1',
      role: 'assistant',
      content: [{ type: 'tool_use', id: 't', name: 'echo', input: '{"a":' }],
    },
  ])
  expect(result[1]).toMatchObject({
    tool_calls: [{ function: { arguments: '{}' } }],
  })
})

// Los resúmenes de compaction van sin tools, pero el historial las usó
test('sin tools, las llamadas del historial viajan como texto', () => {
  const result = toChatMessages(
    's',
    [
      {
        id: '1',
        role: 'assistant',
        content: [{ type: 'tool_use', id: 't', name: 'echo', input: {} }],
      },
      {
        id: '2',
        role: 'user',
        content: [{ type: 'tool_result', toolUseId: 't', content: 'r' }],
      },
    ],
    { toolBlocks: false },
  )
  expect(result.slice(1)).toEqual([
    { role: 'assistant', content: '[Llamada a echo: {}]' },
    { role: 'user', content: '[Resultado: r]' },
  ])
})

test('un fallo temporal al renovar el token es reintentable', async () => {
  const down = Bun.serve({
    port: 0,
    fetch: () => new Response('caído', { status: 503 }),
  })
  const previous = process.env.KYUBI_COPILOT_GITHUB_API_URL
  process.env.KYUBI_COPILOT_GITHUB_API_URL = down.url.origin
  try {
    await setCredential('copilot', {
      type: 'oauth',
      accessToken: 'viejo',
      refreshToken: 'gho_github',
      expiresAt: 0,
    })
    await expect(getCopilotToken()).rejects.toMatchObject({
      kind: 'overloaded',
      retryable: true,
    })
  } finally {
    process.env.KYUBI_COPILOT_GITHUB_API_URL = previous
    down.stop(true)
  }
})

test('si no se puede listar los modelos, no lanza', async () => {
  const previous = process.env.KYUBI_COPILOT_API_URL
  const broken = Bun.serve({ port: 0, fetch: () => new Response('<html>') })
  process.env.KYUBI_COPILOT_API_URL = broken.url.origin
  try {
    await setCredential('copilot', {
      type: 'oauth',
      accessToken: 't',
      refreshToken: 'g',
      expiresAt: Date.now() + 3600_000,
    })
    expect(await refreshModels(new CopilotProvider())).toBe(false)
  } finally {
    process.env.KYUBI_COPILOT_API_URL = previous
    broken.stop(true)
  }
})
