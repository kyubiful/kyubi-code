// Copilot sirve cada modelo por una API distinta. Un servidor local las simula
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { getCredential, setCredential } from '../../core/auth-store.ts'
import type { StreamRequest } from '../../core/provider.ts'
import type { Message } from '../../core/types.ts'
import { getCopilotToken } from './auth.ts'
import { CopilotProvider } from './index.ts'

type Call = { path: string; headers: Headers; body: any }
let calls: Call[] = []
let replies: Response[] = []

const sse = (events: object[]) =>
  new Response(
    events
      .map(
        (e: any) =>
          `event: ${e.type ?? 'message'}\ndata: ${JSON.stringify(e)}\n\n`,
      )
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  )

const messagesReply = () =>
  sse([
    {
      type: 'message_start',
      message: {
        content: [],
        usage: { input_tokens: 5, output_tokens: 0 },
      },
    },
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'thinking' },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'signature_delta', signature: 'firma' },
    },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'text', text: '' },
    },
    {
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'text_delta', text: 'hola' },
    },
    { type: 'content_block_stop', index: 1 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn' },
      usage: { output_tokens: 2 },
    },
    { type: 'message_stop' },
  ])

const responsesReply = () =>
  sse([
    { type: 'response.output_text.delta', delta: 'hola' },
    {
      type: 'response.output_item.done',
      item: {
        type: 'reasoning',
        id: 'r1',
        summary: [],
        encrypted_content: 'x',
      },
    },
    {
      type: 'response.output_item.done',
      item: {
        type: 'function_call',
        id: 'f1',
        call_id: 'call_1',
        name: 'echo',
        arguments: '{"text":"a"}',
      },
    },
    { type: 'response.completed', response: {} },
  ])

const server = Bun.serve({
  port: 0,
  fetch: async (req) => {
    const path = new URL(req.url).pathname
    if (path === '/copilot_internal/v2/token') {
      return Response.json({
        token: 'nuevo',
        expires_at: Math.floor(Date.now() / 1000) + 1800,
        endpoints: { api: 'https://api.business.githubcopilot.com' },
      })
    }
    if (path === '/models') {
      const model = (id: string, supported?: string[], extra = {}) => ({
        id,
        name: id,
        model_picker_enabled: true,
        supported_endpoints: supported,
        capabilities: {
          type: 'chat',
          supports: { adaptive_thinking: true, reasoning_effort: ['low'] },
        },
        ...extra,
      })
      return Response.json({
        data: [
          model('claude-x', ['/v1/messages', '/chat/completions']),
          model('gpt-6-x', ['/responses']),
          model('gemini-x', ['/chat/completions']),
          model('gpt-6-viejo'),
          model('solo-imagen', ['/v1/images/generations']),
          model('prohibido', ['/responses'], {
            policy: { state: 'disabled' },
          }),
        ],
      })
    }
    calls.push({ path, headers: req.headers, body: await req.json() })
    return replies.shift() ?? new Response('sin respuesta', { status: 500 })
  },
})

const vars = ['KYUBI_COPILOT_API_URL', 'KYUBI_COPILOT_GITHUB_API_URL']
const previous = vars.map((name) => process.env[name])
beforeAll(() => {
  for (const name of vars) process.env[name] = server.url.origin
})
afterAll(() => {
  server.stop(true)
  vars.forEach((name, i) => {
    if (previous[i]) process.env[name] = previous[i]
    else delete process.env[name]
  })
})
beforeEach(async () => {
  calls = []
  replies = []
  await setCredential('copilot', {
    type: 'oauth',
    accessToken: 'tok',
    refreshToken: 'g',
    expiresAt: Date.now() + 3600_000,
  })
})

const request = (model: string, messages: Message[] = []): StreamRequest => ({
  model,
  system: 'sistema',
  messages: messages.length
    ? messages
    : [{ id: '1', role: 'user', content: [{ type: 'text', text: 'hola' }] }],
  tools: [{ name: 'echo', description: 'eco', inputSchema: {} }],
})
const run = (req: StreamRequest) =>
  Array.fromAsync(
    new CopilotProvider().stream(req, new AbortController().signal),
  )
const thinking = (provider: string, data: unknown): Message[] => [
  { id: '1', role: 'user', content: [{ type: 'text', text: 'hola' }] },
  {
    id: '2',
    role: 'assistant',
    content: [
      { type: 'thinking', text: '', providerData: { provider, data } },
      { type: 'text', text: 'vale' },
    ],
  },
  { id: '3', role: 'user', content: [{ type: 'text', text: 'sigue' }] },
]

test('/models: cada modelo se apunta la API que le toca', async () => {
  const models = await new CopilotProvider().fetchModels(
    AbortSignal.timeout(2000),
  )
  expect(models.map((m) => [m.id, m.api])).toEqual([
    ['claude-x', 'messages'],
    ['gpt-6-x', 'responses'],
    ['gemini-x', 'chat'],
    ['gpt-6-viejo', 'responses'], // sin el dato, se deduce del nombre
  ])
})

test('un GPT va por /responses', async () => {
  replies = [responsesReply()]
  const events = await run(request('gpt-6-sol'))
  expect(calls[0]!.path).toBe('/responses')
  expect(calls[0]!.headers.get('authorization')).toBe('Bearer tok')
  expect(calls[0]!.headers.get('x-initiator')).toBe('user')
  expect(calls[0]!.body).toMatchObject({
    model: 'gpt-6-sol',
    instructions: 'sistema',
    store: false,
    stream: true,
  })
  expect(events).toContainEqual({
    type: 'tool_use',
    id: 'call_1',
    name: 'echo',
    input: { text: 'a' },
  })
  expect(events).toContainEqual({
    type: 'thinking_end',
    providerData: {
      provider: 'copilot-responses',
      data: { type: 'reasoning', summary: [], encrypted_content: 'x' },
    },
  })
  expect(events.at(-1)).toEqual({ type: 'done', stopReason: 'tool_use' })
})

test('un modelo con /v1/messages va por la API de Anthropic sin tu API key', async () => {
  const key = process.env.ANTHROPIC_API_KEY
  process.env.ANTHROPIC_API_KEY = 'sk-secreta'
  const models = spyOn(CopilotProvider.prototype, 'models').mockReturnValue([
    {
      id: 'claude-x',
      name: 'x',
      api: 'messages',
      contextWindow: 1000,
      maxOutputTokens: 321,
      supportsThinking: true,
    },
  ])
  try {
    replies = [messagesReply()]
    const events = await run(request('claude-x'))
    const call = calls[0]!
    expect(call.path).toBe('/v1/messages')
    expect(call.headers.get('authorization')).toBe('Bearer tok')
    expect([...call.headers.values()].join()).not.toContain('sk-secreta')
    expect(call.body).toMatchObject({
      model: 'claude-x',
      max_tokens: 321,
      thinking: { type: 'adaptive', display: 'summarized' },
    })
    expect(call.body.tools[0]).not.toHaveProperty('eager_input_streaming')
    expect(events).toContainEqual({ type: 'text_delta', text: 'hola' })
    expect(events).toContainEqual({
      type: 'thinking_end',
      providerData: {
        provider: 'copilot-messages',
        data: { type: 'thinking', thinking: '', signature: 'firma' },
      },
    })
  } finally {
    models.mockRestore()
    if (key) process.env.ANTHROPIC_API_KEY = key
    else delete process.env.ANTHROPIC_API_KEY
  }
})

test('el razonamiento de otro origen no se envía', async () => {
  replies = [responsesReply()]
  await run(
    request('gpt-6-sol', thinking('openai', { type: 'reasoning', de: 'otro' })),
  )
  expect(JSON.stringify(calls[0]!.body)).not.toContain('otro')
})

test('si Copilot rechaza el razonamiento anterior, se repite sin él', async () => {
  replies = [
    new Response('invalid encrypted reasoning content', { status: 400 }),
    responsesReply(),
  ]
  const item = { type: 'reasoning', summary: [], encrypted_content: 'previo' }
  const events = await run(
    request('gpt-6-sol', thinking('copilot-responses', item)),
  )
  expect(JSON.stringify(calls[0]!.body)).toContain('previo')
  expect(JSON.stringify(calls[1]!.body)).not.toContain('previo')
  expect(events).toContainEqual({ type: 'text_delta', text: 'hola' })
})

test('una respuesta de /responses cortada es un error reintentable', async () => {
  replies = [sse([{ type: 'response.output_text.delta', delta: 'ho' }])]
  await expect(run(request('gpt-6-sol'))).rejects.toMatchObject({
    name: 'ProviderError',
    retryable: true,
  })
})

test('un 401 de /v1/messages sugiere el login de copilot', async () => {
  const models = spyOn(CopilotProvider.prototype, 'models').mockReturnValue([
    {
      id: 'c',
      name: 'c',
      api: 'messages',
      contextWindow: 1,
      maxOutputTokens: 1,
    },
  ])
  try {
    replies = [new Response('no', { status: 401 })]
    await expect(run(request('c'))).rejects.toMatchObject({
      kind: 'auth',
      message: expect.stringContaining('kyubi login copilot'),
    })
  } finally {
    models.mockRestore()
  }
})

test('se usa la URL de la API que indica tu cuenta', async () => {
  await setCredential('copilot', {
    type: 'oauth',
    accessToken: 'viejo',
    refreshToken: 'g',
    expiresAt: 0,
  })
  await getCopilotToken()
  expect(await getCredential('copilot')).toMatchObject({
    apiUrl: 'https://api.business.githubcopilot.com',
  })

  delete process.env.KYUBI_COPILOT_API_URL
  const fetch = spyOn(globalThis, 'fetch').mockResolvedValue(responsesReply())
  try {
    await run(request('gpt-6-sol'))
    expect(String(fetch.mock.calls[0]![0])).toBe(
      'https://api.business.githubcopilot.com/responses',
    )
  } finally {
    fetch.mockRestore()
    process.env.KYUBI_COPILOT_API_URL = server.url.origin
  }
})

const onlyMessages = () =>
  spyOn(CopilotProvider.prototype, 'models').mockReturnValue([
    {
      id: 'claude-x',
      name: 'x',
      api: 'messages',
      contextWindow: 1000,
      maxOutputTokens: 100,
    },
  ])

// El SDK de Anthropic añade esta variable a todos sus clientes
test('ANTHROPIC_CUSTOM_HEADERS no llega a Copilot', async () => {
  const previous = process.env.ANTHROPIC_CUSTOM_HEADERS
  process.env.ANTHROPIC_CUSTOM_HEADERS =
    'x-api-key: sk-secreta\nAuthorization: Bearer otro-secreto\nx-gateway: secreto'
  const models = onlyMessages()
  try {
    replies = [messagesReply()]
    await run(request('claude-x'))
    const headers = [...calls[0]!.headers.values()].join()
    expect(headers).not.toContain('secret')
    expect(calls[0]!.headers.get('authorization')).toBe('Bearer tok')
    expect(calls[0]!.headers.get('anthropic-version')).toBeTruthy()
  } finally {
    models.mockRestore()
    if (previous) process.env.ANTHROPIC_CUSTOM_HEADERS = previous
    else delete process.env.ANTHROPIC_CUSTOM_HEADERS
  }
})

// Con una baseURL vacía el SDK usaría api.anthropic.com
test('con KYUBI_COPILOT_API_URL vacía el token no sale hacia Anthropic', async () => {
  process.env.KYUBI_COPILOT_API_URL = ''
  const models = onlyMessages()
  const fetch = spyOn(globalThis, 'fetch').mockResolvedValue(messagesReply())
  try {
    await run(request('claude-x'))
    expect(String(fetch.mock.calls[0]![0])).toStartWith(
      'https://api.githubcopilot.com/v1/messages',
    )
  } finally {
    fetch.mockRestore()
    models.mockRestore()
    process.env.KYUBI_COPILOT_API_URL = server.url.origin
  }
})
