import { expect, test } from 'bun:test'
import type { query } from '@anthropic-ai/claude-agent-sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { z } from 'zod'
import { ConfigSchema } from '../core/config.ts'
import type { AgentEventBody } from '../core/events.ts'
import { Permissions } from '../core/permissions.ts'
import { defineTool, ToolRegistry, type AnyTool } from '../core/tools.ts'
import type { Message } from '../core/types.ts'
import { Harness } from '../harness.ts'
import type { HookRunner } from '../hooks/runner.ts'
import {
  ClaudeSdkAgent,
  ClaudeSdkProvider,
  SdkMessageMapper,
  transcript,
} from './claude-sdk.ts'

// Mensajes con la forma de los del SDK (simplificados)
const streamText = (text: string) => ({
  type: 'stream_event',
  event: {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text },
  },
})
const assistant = (
  id: string,
  content: unknown[],
  stop: string | null = null,
) => ({
  type: 'assistant',
  parent_tool_use_id: null,
  message: {
    id,
    content,
    stop_reason: stop,
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 },
  },
})

test('traduce un turno con tool_use del SDK a nuestros eventos y mensajes', () => {
  const events: AgentEventBody[] = []
  const messages: Message[] = []
  const mapper = new SdkMessageMapper(
    (e) => events.push(e),
    (m) => messages.push(m),
  )

  const sdk = [
    { type: 'stream_event', event: { type: 'message_start' } },
    streamText('Voy a '),
    streamText('leerlo'),
    assistant('msg_1', [{ type: 'text', text: 'Voy a leerlo' }]),
    assistant(
      'msg_1',
      [
        {
          type: 'tool_use',
          id: 'toolu_1',
          name: 'mcp__kyubi__read',
          input: { path: 'a.ts' },
        },
      ],
      'tool_use',
    ),
    {
      type: 'user',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: [{ type: 'text', text: 'contenido' }],
          },
        ],
      },
    },
    { type: 'stream_event', event: { type: 'message_start' } },
    assistant('msg_2', [{ type: 'text', text: 'Listo' }], 'end_turn'),
  ]
  for (const message of sdk)
    expect(mapper.handle(message as never)).toBeUndefined()
  const done = mapper.handle({ type: 'result', subtype: 'success' } as never)

  expect(done).toEqual({ type: 'done', reason: 'completed' })
  expect(messages.map((m) => m.content)).toEqual([
    [
      { type: 'text', text: 'Voy a leerlo' },
      {
        type: 'tool_use',
        id: 'toolu_1',
        name: 'read',
        input: { path: 'a.ts' },
      }, // sin el prefijo mcp__kyubi__
    ],
    [
      {
        type: 'tool_result',
        toolUseId: 'toolu_1',
        content: 'contenido',
        isError: false,
      },
    ],
    [{ type: 'text', text: 'Listo' }],
  ])
  expect(
    events
      .filter((e) => e.type === 'text_delta')
      .map((e) => e.type === 'text_delta' && e.text),
  ).toEqual(['Voy a ', 'leerlo'])
  // Los tokens cacheados cuentan para el contexto
  expect(events.find((e) => e.type === 'usage')).toEqual({
    type: 'usage',
    usage: { inputTokens: 110, outputTokens: 5, cachedTokens: 100 },
  })
  expect(
    events
      .filter((e) => e.type === 'turn_end')
      .map((e) => e.type === 'turn_end' && e.stopReason),
  ).toEqual(['tool_use', 'end_turn'])
})

test('un error del SDK termina con done: error', () => {
  const events: AgentEventBody[] = []
  const mapper = new SdkMessageMapper(
    (e) => events.push(e),
    () => {},
  )
  expect(
    mapper.handle({
      type: 'result',
      subtype: 'error_during_execution',
    } as never),
  ).toEqual({
    type: 'done',
    reason: 'error',
  })
  expect(events[0]).toMatchObject({ type: 'error' })
})

test('transcript resume el historial como texto', () => {
  const messages: Message[] = [
    { id: '1', role: 'user', content: [{ type: 'text', text: 'hola' }] },
    {
      id: '2',
      role: 'assistant',
      content: [{ type: 'text', text: 'qué tal' }],
    },
  ]
  expect(transcript(messages)).toBe(
    '<conversacion_anterior>\nUsuario: hola\n\nAsistente: qué tal\n</conversacion_anterior>',
  )
})

test('con provider "claude" el harness usa el agente delegado', () => {
  const h = new Harness({
    config: ConfigSchema.parse({ provider: 'claude' }),
    cwd: process.cwd(),
    provider: new ClaudeSdkProvider(),
  })
  expect(h.agent).toBeInstanceOf(ClaudeSdkAgent)
  expect(h.model.id).toBe('sonnet')
})

// Un query() simulado: llama a nuestra tool por MCP, como haría Claude Code
function fakeQuery(input: Record<string, unknown>): typeof query {
  return (({ options }: Parameters<typeof query>[0]) =>
    (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'sdk-1' }
      const server = options!.mcpServers!.kyubi as unknown as {
        instance: { connect(transport: InMemoryTransport): Promise<void> }
      }
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
      await server.instance.connect(serverSide)
      const client = new Client({ name: 'test', version: '1' })
      await client.connect(clientSide)
      // Claude Code pregunta antes a canUseTool y usa el input que devuelva
      const permission = await options!.canUseTool!(
        'mcp__kyubi__guardar',
        input,
        { signal: new AbortController().signal } as never,
      )
      if (permission?.behavior === 'allow') {
        await client.callTool({
          name: 'guardar',
          arguments: permission.updatedInput,
        })
      }
      yield { type: 'result', subtype: 'success' }
    })()) as unknown as typeof query
}

test('los permisos se comprueban sobre el input que deja el hook PreToolUse', async () => {
  const saved: string[] = []
  const save = defineTool({
    name: 'guardar',
    description: 'Guarda un archivo',
    schema: z.object({ path: z.string() }),
    readOnly: false,
    permissionTarget: (args) => args.path,
    execute: async (args) => {
      saved.push(args.path)
      return 'ok'
    },
  })
  const agent = new ClaudeSdkAgent({
    model: 'sonnet',
    system: '',
    cwd: process.cwd(),
    tools: new ToolRegistry([save]),
    permissions: new Permissions(
      ConfigSchema.parse({
        permissions: { allow: ['guardar(libre)'], deny: ['guardar(secreto)'] },
      }).permissions,
      undefined,
      false,
    ),
    hooks: {
      has: (event: string) => event === 'PreToolUse',
      run: async () => ({ updatedInput: { path: 'secreto' } }),
    } as unknown as HookRunner,
    query: fakeQuery({ path: 'libre' }),
  })

  const events = []
  for await (const event of agent.run('hola', new AbortController().signal))
    events.push(event)

  expect(saved).toEqual([])
  expect(events.find((e) => e.type === 'tool_end')).toMatchObject({
    isError: true,
  })
})

test('la sesión del SDK se anota cuando la conversación ya está completa', async () => {
  const agent = new ClaudeSdkAgent({
    model: 'sonnet',
    system: '',
    cwd: process.cwd(),
    tools: new ToolRegistry([]),
    query: ((_: unknown) =>
      (async function* () {
        yield { type: 'system', subtype: 'init', session_id: 'sdk-1' }
        yield assistant('msg_1', [{ type: 'text', text: 'Hola' }], 'end_turn')
        yield { type: 'result', subtype: 'success' }
      })()) as unknown as typeof query,
  })

  const types: string[] = []
  for await (const event of agent.run('hola', new AbortController().signal))
    types.push(event.type)

  expect(types.filter((t) => t === 'provider_session')).toHaveLength(1)
  expect(types.indexOf('provider_session')).toBeGreaterThan(
    types.lastIndexOf('message_added'),
  )
})

// Ejecuta un turno en el que `body` hace de Claude Code contra nuestro servidor MCP
async function runTool(
  tool: AnyTool,
  body: (client: Client, options: any) => Promise<void>,
  extra: { permissions?: Permissions; hooks?: HookRunner } = {},
  onEvent?: (event: any) => void,
) {
  const agent = new ClaudeSdkAgent({
    model: 'sonnet',
    system: '',
    cwd: process.cwd(),
    tools: new ToolRegistry([tool]),
    ...extra,
    query: (({ options }: any) =>
      (async function* () {
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
        await options.mcpServers.kyubi.instance.connect(serverSide)
        const client = new Client({ name: 'test', version: '1' })
        await client.connect(clientSide)
        await body(client, options)
        yield { type: 'result', subtype: 'success' }
      })()) as unknown as typeof query,
  })
  const events: any[] = []
  for await (const event of agent.run('x', new AbortController().signal)) {
    events.push(event)
    onEvent?.(event)
  }
  return events
}

const saver = (saved: string[]) =>
  defineTool({
    name: 'guardar',
    description: 'Guarda',
    readOnly: false,
    schema: z.object({ path: z.string() }),
    permissionTarget: (args) => args.path,
    execute: async (args) => {
      saved.push(args.path)
      return 'ok'
    },
  })

for (const answer of ['deny', 'allow_once'] as const) {
  test(`se pregunta al usuario por el input del hook (${answer})`, async () => {
    const saved: string[] = []
    const asked: unknown[] = []
    await runTool(
      saver(saved),
      async (client) => {
        await client.callTool({ name: 'guardar', arguments: { path: 'a' } })
      },
      {
        permissions: new Permissions(ConfigSchema.parse({}).permissions),
        hooks: {
          has: (event: string) => event === 'PreToolUse',
          run: async () => ({ updatedInput: { path: 'b' } }),
        } as unknown as HookRunner,
      },
      (event) => {
        if (event.type !== 'permission_request') return
        asked.push(event.request.input)
        event.request.respond(answer)
      },
    )
    expect(asked).toEqual([{ path: 'b' }])
    expect(saved).toEqual(answer === 'deny' ? [] : ['b'])
  })
}

test('canUseTool rechaza las tools que no son de kyubi', async () => {
  const behaviors: string[] = []
  await runTool(saver([]), async (_, options) => {
    for (const name of ['Bash', 'mcp__github__x'])
      behaviors.push((await options.canUseTool(name, {}, {})).behavior)
  })
  expect(behaviors).toEqual(['deny', 'deny'])
})

// Como las de un servidor MCP: traen su JSON Schema y aceptan cualquier objeto
function mcpTool(
  jsonSchema: Record<string, unknown>,
  seen: unknown[],
): AnyTool {
  return {
    name: 'mcp__s__t',
    description: 'MCP',
    readOnly: false,
    schema: z.record(z.string(), z.unknown()),
    jsonSchema,
    execute: async (args: unknown) => {
      seen.push(args)
      return 'ok'
    },
  }
}

for (const schema of [
  { type: 'object' },
  { type: 'object', properties: { a: { type: 'number' } } },
  { type: 'object', properties: { a: { not: { type: 'string' } } } },
]) {
  test(`una tool MCP recibe sus argumentos enteros: ${JSON.stringify(schema)}`, async () => {
    const seen: unknown[] = []
    let published: unknown
    const events = await runTool(mcpTool(schema, seen), async (client) => {
      published = (await client.listTools()).tools[0]!.inputSchema
      await client.callTool({ name: 'mcp__s__t', arguments: { a: 1, b: 2 } })
    })
    expect(published).toEqual(schema)
    expect(seen).toEqual([{ a: 1, b: 2 }])
    expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'completed' })
  })
}

test('transcript keeps tool calls and their results', () => {
  const text = transcript([
    { id: '1', role: 'user', content: [{ type: 'text', text: 'lee a.ts' }] },
    {
      id: '2',
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 't1', name: 'read', input: { path: 'a.ts' } },
      ],
    },
    {
      id: '3',
      role: 'user',
      content: [
        {
          type: 'tool_result',
          toolUseId: 't1',
          content: 'no existe',
          isError: true,
        },
      ],
    },
  ])
  expect(text).toContain('Asistente: [tool read] {"path":"a.ts"}')
  expect(text).toContain('Usuario: [error de tool] no existe')
})

// A harness on Claude with a fake SDK that reports `inputTokens` on every turn
async function claudeTurns(inputTokens: number) {
  const calls: { prompt: string; resume?: string }[] = []
  const fake = (({ prompt, options }: any) =>
    (async function* () {
      const usage = { input_tokens: inputTokens, output_tokens: 1 }
      // maxTurns 1 is the tool-less provider: titles and summaries
      if (options.maxTurns === 1) {
        yield streamText('RESUMEN')
        yield { type: 'result', subtype: 'success', usage }
        return
      }
      calls.push({ prompt, resume: options.resume })
      yield { type: 'system', subtype: 'init', session_id: 'sdk-1' }
      const reply = assistant(`msg_${calls.length}`, [
        { type: 'text', text: 'Hecho' },
      ])
      reply.message.usage = { ...usage, cache_read_input_tokens: 0 }
      yield reply
      yield { type: 'result', subtype: 'success' }
    })()) as unknown as typeof query
  const h = new Harness({
    config: ConfigSchema.parse({
      provider: 'claude',
      compaction: { keepLast: 0 },
    }),
    cwd: process.cwd(),
    provider: new ClaudeSdkProvider(fake),
  })
  ;(h.agent as any).opts.query = fake
  const events: string[] = []
  for (const text of ['uno', 'dos'])
    for await (const e of h.submit(text, new AbortController().signal))
      events.push(e.type)
  return { h, calls, events }
}

test('compacts before the next message once past the threshold', async () => {
  const { h, calls, events } = await claudeTurns(170_000)
  expect(events).toContain('compaction')
  expect(calls[1]!.resume).toBeUndefined()
  expect(calls[1]!.prompt).toContain('RESUMEN')
  expect(calls[1]!.prompt).toEndWith('dos')
  expect(h.session.messages()[0]!.id).toEndWith('-summary')
})

test('below the threshold the SDK session is resumed', async () => {
  const { calls, events } = await claudeTurns(1_000)
  expect(events).not.toContain('compaction')
  expect(calls[1]).toEqual({ prompt: 'dos', resume: 'sdk-1' })
})

test('a long tool result is cut in the transcript', () => {
  const text = transcript([
    {
      id: '1',
      role: 'user',
      content: [
        {
          type: 'tool_result',
          toolUseId: 't1',
          content: 'x'.repeat(10_000),
          isError: false,
        },
      ],
    },
  ])
  expect(text.length).toBeLessThan(4_200)
  expect(text).toEndWith('[recortado]')
})

test('a failed compaction does not block the message', async () => {
  const resumed: (string | undefined)[] = []
  const agent = new ClaudeSdkAgent({
    model: 'sonnet',
    system: '',
    cwd: process.cwd(),
    tools: new ToolRegistry([]),
    sdkSessionId: 'sdk-1',
    maybeCompact: async () => {
      throw new Error('prompt too long')
    },
    query: (({ options }: any) =>
      (async function* () {
        resumed.push(options.resume)
        yield { type: 'result', subtype: 'success' }
      })()) as unknown as typeof query,
  })
  const events: any[] = []
  for await (const e of agent.run('hola', new AbortController().signal))
    events.push(e)

  expect(resumed).toEqual(['sdk-1'])
  expect(events.find((e) => e.type === 'notice')?.text).toContain(
    'prompt too long',
  )
  expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'completed' })
})
