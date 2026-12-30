import { afterAll, expect, test } from 'bun:test'
import { removeCredential, setCredential } from '../../core/auth-store.ts'
import { Agent } from '../../core/agent.ts'
import { ToolRegistry } from '../../core/tools.ts'
import type { Message } from '../../core/types.ts'
import { echoTool } from '../../tools/echo.ts'
import {
  AnthropicStreamMapper,
  toAnthropicMessages,
  toAnthropicTools,
} from './convert.ts'
import { AnthropicProvider, login } from './index.ts'

// Servidor que imita la Messages API: primero pide la tool echo, luego contesta
const requests: Record<string, unknown>[] = []
const sse = (events: object[]) =>
  events
    .map(
      (e) =>
        `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`,
    )
    .join('')
const start = (id: string) => ({
  type: 'message_start',
  message: {
    id,
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    content: [],
    stop_reason: null,
    usage: {
      input_tokens: 10,
      output_tokens: 1,
      cache_read_input_tokens: 90,
      cache_creation_input_tokens: 0,
    },
  },
})
const firstTurn = sse([
  start('msg_1'),
  {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'thinking', thinking: '', signature: '' },
  },
  {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'thinking_delta', thinking: 'Uso echo.' },
  },
  {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'signature_delta', signature: 'firma123' },
  },
  { type: 'content_block_stop', index: 0 },
  {
    type: 'content_block_start',
    index: 1,
    content_block: { type: 'tool_use', id: 'toolu_1', name: 'echo', input: {} },
  },
  {
    type: 'content_block_delta',
    index: 1,
    delta: { type: 'input_json_delta', partial_json: '{"text":' },
  },
  {
    type: 'content_block_delta',
    index: 1,
    delta: { type: 'input_json_delta', partial_json: '"hola"}' },
  },
  { type: 'content_block_stop', index: 1 },
  {
    type: 'message_delta',
    delta: { stop_reason: 'tool_use', stop_sequence: null },
    usage: { output_tokens: 20 },
  },
  { type: 'message_stop' },
])
const secondTurn = sse([
  start('msg_2'),
  {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'text', text: '' },
  },
  {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: 'Dijo: hola' },
  },
  { type: 'content_block_stop', index: 0 },
  {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: 5 },
  },
  { type: 'message_stop' },
])
const server = Bun.serve({
  port: 0,
  routes: {
    '/v1/messages': async (req) => {
      requests.push((await req.json()) as Record<string, unknown>)
      const body = requests.length === 1 ? firstTurn : secondTurn
      return new Response(body, {
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  },
})
afterAll(() => server.stop())

test('el agent loop funciona con la Messages API (servidor simulado)', async () => {
  process.env.ANTHROPIC_BASE_URL = server.url.origin
  process.env.ANTHROPIC_API_KEY = 'test-key'
  const agent = new Agent({
    provider: new AnthropicProvider(),
    model: 'claude-opus-5-5',
    tools: new ToolRegistry([echoTool]),
    system: 'sistema',
    cwd: '.',
  })
  const events = await Array.fromAsync(
    agent.run('di hola', new AbortController().signal),
  )
  expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'completed' })
  expect(agent.messages[1]!.content).toEqual([
    {
      type: 'thinking',
      text: 'Uso echo.',
      providerData: {
        provider: 'anthropic',
        data: {
          type: 'thinking',
          thinking: 'Uso echo.',
          signature: 'firma123',
        },
      },
    },
    { type: 'tool_use', id: 'toolu_1', name: 'echo', input: { text: 'hola' } },
  ])
  expect(agent.messages.at(-1)!.content).toEqual([
    { type: 'text', text: 'Dijo: hola' },
  ])
  expect(events.find((e) => e.type === 'usage')).toMatchObject({
    usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 90 },
  })

  // La segunda petición reenvía el thinking con su firma y el tool_result
  const second = requests[1] as {
    messages: unknown[]
    thinking: unknown
    cache_control: unknown
    tools: { eager_input_streaming: boolean }[]
  }
  expect(second.thinking).toMatchObject({
    type: 'adaptive',
    display: 'summarized',
  })
  expect(second.cache_control).toEqual({ type: 'ephemeral' })
  // Si el historial cambia, la API descarta el thinking afectado en vez de fallar
  expect(requests[1]!.thinking).toMatchObject({
    block_binding: { prefix_mismatch_behavior: 'drop_block' },
  })
  expect(requests[1]!.fallbacks).toBe('default')
  expect(second.tools[0]!.eager_input_streaming).toBe(true)
  expect(second.messages).toEqual([
    { role: 'user', content: [{ type: 'text', text: 'di hola' }] },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'Uso echo.', signature: 'firma123' },
        {
          type: 'tool_use',
          id: 'toolu_1',
          name: 'echo',
          input: { text: 'hola' },
        },
      ],
    },
    {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_1',
          content: 'hola',
          is_error: false,
        },
      ],
    },
  ])
  delete process.env.ANTHROPIC_BASE_URL
  delete process.env.ANTHROPIC_API_KEY
})

test('descarta el thinking de otros providers y los textos vacíos', () => {
  const messages: Message[] = [
    { id: '1', role: 'user', content: [{ type: 'text', text: 'hola' }] },
    {
      id: '2',
      role: 'assistant',
      content: [
        {
          type: 'thinking',
          text: 'x',
          providerData: { provider: 'openai', data: {} },
        },
        { type: 'text', text: '' },
        { type: 'text', text: 'respuesta' },
      ],
    },
    { id: '3', role: 'user', content: [{ type: 'text', text: 'sigue' }] },
  ]
  expect(toAnthropicMessages(messages)).toEqual([
    { role: 'user', content: [{ type: 'text', text: 'hola' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'respuesta' }] },
    { role: 'user', content: [{ type: 'text', text: 'sigue' }] },
  ])
})

const toolBlock = (index: number, json: string) => [
  {
    type: 'content_block_start',
    index,
    content_block: { type: 'tool_use', id: `t${index}`, name: 'echo' },
  },
  {
    type: 'content_block_delta',
    index,
    delta: { type: 'input_json_delta', partial_json: json },
  },
  { type: 'content_block_stop', index },
]
const ending = (stop_reason: string) => ({
  type: 'message_delta',
  delta: { stop_reason },
  usage: { output_tokens: 1 },
})
const map = (events: object[]) => {
  const mapper = new AnthropicStreamMapper()
  return events.flatMap((event) => mapper.map(event as never))
}

for (const reason of [
  'max_tokens',
  'model_context_window_exceeded',
  'refusal',
]) {
  test(`con stop_reason ${reason} no se ejecuta ninguna tool`, () => {
    const events = map([...toolBlock(0, '{}'), ending(reason)])
    expect(events.filter((e) => e.type === 'tool_use')).toEqual([])
  })
}

const fallbackBlock = {
  type: 'fallback',
  from: { model: 'a' },
  to: { model: 'b' },
}

test('un fallback a mitad de respuesta descarta las tools anteriores y guarda el bloque', () => {
  const events = map([
    ...toolBlock(0, '{}'),
    { type: 'content_block_start', index: 1, content_block: fallbackBlock },
    { type: 'content_block_stop', index: 1 },
    ...toolBlock(2, '{}'),
    ending('tool_use'),
  ])
  expect(events.flatMap((e) => (e.type === 'tool_use' ? [e.id] : []))).toEqual([
    't2',
  ])
  expect(events[0]).toEqual({
    type: 'thinking_end',
    providerData: { provider: 'anthropic', data: fallbackBlock },
  })
})

test('el thinking anterior a un fallback no se reenvía', () => {
  const thinking = (data: object) => ({
    type: 'thinking' as const,
    text: '',
    providerData: { provider: 'anthropic', data },
  })
  const before = { type: 'thinking', thinking: 'a', signature: '1' }
  const after = { type: 'thinking', thinking: 'b', signature: '2' }
  const [message] = toAnthropicMessages([
    {
      id: '1',
      role: 'assistant',
      content: [thinking(before), thinking(fallbackBlock), thinking(after)],
    },
  ])
  expect(message!.content as unknown).toEqual([fallbackBlock, after])
})

test('un input de tool mal formado no estropea el historial', () => {
  const [message] = toAnthropicMessages([
    {
      id: '1',
      role: 'assistant',
      content: [{ type: 'tool_use', id: 't', name: 'echo', input: '{"a":' }],
    },
  ])
  expect(message!.content).toEqual([
    { type: 'tool_use', id: 't', name: 'echo', input: {} },
  ])
})

test('el esquema de una tool siempre declara type object', () => {
  const [tool] = toAnthropicTools([
    { name: 't', description: 'd', inputSchema: { properties: {} } },
  ])
  expect(tool!.input_schema.type).toBe('object')
})

// Los resúmenes de compaction van sin tools, pero el historial las usó
test('sin tools, las llamadas del historial viajan como texto', () => {
  const [assistant, user] = toAnthropicMessages(
    [
      {
        id: '1',
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 't', name: 'echo', input: { text: 'x' } },
        ],
      },
      {
        id: '2',
        role: 'user',
        content: [
          {
            type: 'tool_result',
            toolUseId: 't',
            content: 'x',
            isError: false,
          },
        ],
      },
    ],
    { toolBlocks: false },
  )
  expect(assistant!.content).toEqual([
    { type: 'text', text: '[Llamada a echo: {"text":"x"}]' },
  ])
  expect(user!.content).toEqual([{ type: 'text', text: '[Resultado: x]' }])
})

test('un overloaded a mitad del stream es reintentable', async () => {
  const overloaded = Bun.serve({
    port: 0,
    fetch: () =>
      new Response(
        sse([
          {
            type: 'error',
            error: { type: 'overloaded_error', message: 'Overloaded' },
          },
        ]),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
  })
  process.env.ANTHROPIC_BASE_URL = overloaded.url.origin
  process.env.ANTHROPIC_API_KEY = 'test-key'
  try {
    const stream = new AnthropicProvider().stream(
      { model: 'claude-haiku-5-5', system: '', messages: [], tools: [] },
      new AbortController().signal,
    )
    await expect(Array.fromAsync(stream)).rejects.toMatchObject({
      kind: 'overloaded',
      retryable: true,
    })
  } finally {
    delete process.env.ANTHROPIC_BASE_URL
    delete process.env.ANTHROPIC_API_KEY
    overloaded.stop()
  }
})

test('/login dentro de la TUI no lee de la terminal', async () => {
  const { isTTY, isRaw } = process.stdin
  Object.assign(process.stdin, { isTTY: true, isRaw: true })
  try {
    await expect(login(() => {})).rejects.toThrow('kyubi login anthropic')
  } finally {
    Object.assign(process.stdin, { isTTY, isRaw })
  }
})

test('una key nueva se usa sin reiniciar', async () => {
  const seen: (string | null)[] = []
  const unauthorized = Bun.serve({
    port: 0,
    fetch: (req) => {
      seen.push(
        req.headers.get('authorization') ?? req.headers.get('x-api-key'),
      )
      return Response.json(
        {
          type: 'error',
          error: { type: 'authentication_error', message: 'no' },
        },
        { status: 401 },
      )
    },
  })
  process.env.ANTHROPIC_BASE_URL = unauthorized.url.origin
  const provider = new AnthropicProvider()
  const call = () =>
    Array.fromAsync(
      provider.stream(
        { model: 'claude-opus-5-5', system: '', messages: [], tools: [] },
        new AbortController().signal,
      ),
    ).catch(() => {})
  try {
    await setCredential('anthropic', { type: 'api', key: 'vieja' })
    await call()
    await setCredential('anthropic', { type: 'api', key: 'nueva' })
    await call()
    expect(seen.map((key) => key?.replace('Bearer ', ''))).toEqual([
      'vieja',
      'nueva',
    ])
  } finally {
    await removeCredential('anthropic')
    delete process.env.ANTHROPIC_BASE_URL
    unauthorized.stop(true)
  }
})

// Pasa tras una compaction a mitad del loop: resumen + "Entendido"
test('el historial enviado nunca termina en un turno del asistente', () => {
  const result = toAnthropicMessages([
    { id: '1', role: 'user', content: [{ type: 'text', text: 'resumen' }] },
    {
      id: '2',
      role: 'assistant',
      content: [{ type: 'text', text: 'Entendido.' }],
    },
  ])
  expect(result.at(-1)).toEqual({
    role: 'user',
    content: [{ type: 'text', text: 'Continúa.' }],
  })
})
