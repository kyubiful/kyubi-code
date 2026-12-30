import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigSchema, type ConfigInput } from '../core/config'
import type { StreamRequest } from '../core/provider'
import { Harness, type HarnessOptions } from '../harness'
import { MockProvider, type MockTurn } from '../providers/mock'
import { SessionStore } from '../session/store'
import { builtinAgents } from './index'
import type { AgentDefinition } from './types'

const primary = (name: string, tools?: string[]): AgentDefinition => ({
  name,
  description: name,
  mode: 'primary',
  tools,
  systemPrompt: `Eres ${name}.`,
  source: 'project',
})

let dir: string
let requests: StreamRequest[]
let steps: MockTurn[]
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kyubi-options-'))
  requests = []
  steps = []
})
afterEach(() => rm(dir, { recursive: true, force: true }))

function harness(
  agents: AgentDefinition[],
  config: ConfigInput = {},
  opts: Partial<HarnessOptions> = {},
) {
  return new Harness({
    config: ConfigSchema.parse({ provider: 'mock', ...config }),
    cwd: dir,
    provider: new MockProvider((req) => {
      requests.push(req)
      return steps.shift() ?? { text: 'vale' }
    }),
    agents: [...builtinAgents, ...agents],
    ...opts,
  })
}

const run = async (h: Harness, text: string) => {
  const events = await Array.fromAsync(
    h.submit(text, new AbortController().signal),
  )
  await h.flush()
  return events
}
const delegate = (type: string): MockTurn => ({
  toolCalls: [
    { name: 'agent', input: { type, description: 'd', prompt: 'p' } },
  ],
})
const agentDescription = () =>
  requests.at(-1)!.tools.find((tool) => tool.name === 'agent')!.description

test('agent(explore) solo deja delegar en explore', async () => {
  const h = harness([primary('jefe', ['read', 'agent(explore)'])])
  h.switchAgent('jefe')
  steps = [delegate('general')]
  const events = await run(h, 'hola')
  expect(agentDescription()).toContain('- explore:')
  expect(agentDescription()).not.toContain('- general:')
  const result = events.find((e) => e.type === 'tool_end')!
  expect(result).toMatchObject({ isError: true })
  expect(JSON.stringify(result)).toContain('No existe el subagente')
})

test('varias entradas agent(...) se suman y sin paréntesis vale cualquiera', async () => {
  const h = harness([
    primary('dos', ['agent(explore)', 'agent(general)']),
    primary('todos', ['agent']),
  ])
  for (const name of ['dos', 'todos']) {
    h.switchAgent(name)
    await run(h, 'hola')
    expect(agentDescription()).toContain('- explore:')
    expect(agentDescription()).toContain('- general:')
  }
})

test('una tool o un subagente mal escrito es un error y no cambia de agente', () => {
  const h = harness([
    primary('mayusculas', ['Read', 'Grep']),
    primary('patron', ['bash(git *)']),
    primary('otro', ['agent(explorador)']),
    primary('bien', ['read', 'mcp__github__*', 'skill']),
  ])
  expect(() => h.switchAgent('mayusculas')).toThrow('Read, Grep')
  expect(() => h.switchAgent('patron')).toThrow('bash(git *)')
  expect(() => h.switchAgent('otro')).toThrow('explorador')
  expect(h.agentName).toBe('kyubi')
  h.switchAgent('bien')
  expect(h.agentName).toBe('bien')
})

test('tab se salta un agente roto y lo avisa', () => {
  const h = harness([primary('roto', ['Read']), primary('bien', ['read'])])
  const errors = h.cycleAgent()
  expect(h.agentName).toBe('bien')
  expect(errors.join()).toContain('Read')
})

test('al retomar una sesión se recupera su agente', async () => {
  const agents = [primary('jefe', ['read'])]
  const first = harness(agents)
  first.switchAgent('jefe')
  await run(first, 'hola')
  const id = first.session.id

  const again = harness(agents)
  again.loadSession(await SessionStore.find(dir, id))
  expect(again.agentName).toBe('jefe')

  const resumed = harness(
    agents,
    {},
    { session: await SessionStore.find(dir, id) },
  )
  expect(resumed.agentName).toBe('jefe')

  expect(() => harness([], {}, { session: again.session })).toThrow('jefe')
})

test('el agente al arrancar: --agent, luego la sesión, luego defaultAgent', async () => {
  const agents = [primary('jefe'), primary('otro')]
  expect(harness(agents, { defaultAgent: 'jefe' }).agentName).toBe('jefe')
  expect(
    harness(agents, { defaultAgent: 'jefe' }, { agent: 'otro' }).agentName,
  ).toBe('otro')
  expect(() => harness(agents, {}, { agent: 'nadie' })).toThrow('nadie')
})

test('/clear y /resume avisan sin que el redibujado borre el aviso', async () => {
  const h = harness([])
  const events = await run(h, '/clear')
  const types = events.map((e) => e.type)
  expect(types.indexOf('session_loaded')).toBeLessThan(types.indexOf('notice'))
})
