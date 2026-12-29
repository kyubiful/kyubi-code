import { afterEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import { ConfigSchema } from '../core/config.ts'
import { Harness } from '../harness.ts'
import { MockProvider } from '../providers/mock.ts'
import { McpManager } from './manager.ts'

const server = {
  command: 'bun',
  args: [join(import.meta.dir, 'fixtures/test-server.ts')],
}
let manager: McpManager | undefined
let harness: Harness | undefined
afterEach(async () => {
  await manager?.close()
  await harness?.close()
  manager = harness = undefined
})

const ctx = { cwd: '.', signal: new AbortController().signal, agentId: 'test' }

test('conecta por stdio y envuelve las tools', async () => {
  manager = new McpManager(
    { test: { ...server, type: 'stdio' } },
    process.cwd(),
  )
  await manager.connectAll()
  expect(manager.status()).toEqual([
    { name: 'test', state: 'connected', toolCount: 2 },
  ])
  const [add, fail] = manager.tools()
  expect(add!.name).toBe('mcp__test__add')
  expect(add!.readOnly).toBe(true) // por la anotación readOnlyHint
  expect(add!.jsonSchema).toMatchObject({
    properties: { a: { type: 'number' } },
  })
  expect(await add!.execute({ a: 2, b: 3 }, ctx)).toBe('5')
  expect(add!.execute({}, ctx)).rejects.toThrow()
  expect(fail!.execute({}, ctx)).rejects.toThrow('algo salió mal')
})

test('un servidor que no arranca queda como failed sin romper nada', async () => {
  manager = new McpManager(
    { roto: { command: 'no-existe-este-comando', args: [] } },
    process.cwd(),
  )
  await manager.connectAll()
  expect(manager.status()[0]).toMatchObject({ name: 'roto', state: 'failed' })
  expect(manager.tools()).toEqual([])
})

test('el agente usa una tool MCP', async () => {
  const provider = new MockProvider([
    { toolCalls: [{ name: 'mcp__test__add', input: { a: 20, b: 22 } }] },
    { text: 'hecho' },
  ])
  harness = new Harness({
    config: ConfigSchema.parse({
      provider: 'mock',
      mcpServers: { test: server },
      permissions: { allow: ['mcp__test__*'] },
    }),
    cwd: process.cwd(),
    provider,
  })
  await harness.connectMcp()
  await Array.fromAsync(harness.submit('suma', new AbortController().signal))
  expect(
    provider.requests[0]!.tools.some((t) => t.name === 'mcp__test__add'),
  ).toBe(true)
  expect(harness.agent.messages[2]!.content[0]).toMatchObject({
    type: 'tool_result',
    content: '42',
  })
})
