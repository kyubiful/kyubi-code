import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigSchema, type ConfigInput } from '../core/config'
import { Harness, type HarnessOptions } from '../harness'
import { MockProvider } from '../providers/mock'
import { SessionStore } from '../session/store'
import { loadAgents } from './index'
import type { AgentDefinition } from './types'

const primary = (name: string, tools?: string[]): AgentDefinition => ({
  name,
  description: name,
  mode: 'primary',
  tools,
  systemPrompt: name,
  source: 'project',
})
const agents = [primary('ro', ['read']), primary('dev')]

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kyubi-sessions-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

const make = (opts: Partial<HarnessOptions> = {}, config: ConfigInput = {}) =>
  new Harness({
    config: ConfigSchema.parse({ provider: 'mock', ...config }),
    cwd: dir,
    provider: new MockProvider(() => ({ text: 'ok' })),
    agents,
    ...opts,
  })
const run = async (h: Harness, text: string) => {
  await Array.fromAsync(h.submit(text, new AbortController().signal))
  await h.flush()
}
const resumed = async (id: string, config: ConfigInput = {}) =>
  make({ session: await SessionStore.find(dir, id) }, config).agentName
const secondPrompt = (h: Harness) =>
  h.session.messages().filter((m) => m.role === 'user')[1]!.id

test('/resume no cambia el agente de la sesión que se deja', async () => {
  const b = make()
  b.switchAgent('dev')
  await run(b, 'b')
  const a = make()
  a.switchAgent('ro')
  await run(a, 'a')
  const id = a.session.id
  await run(a, `/resume ${b.session.id}`)
  expect(a.agentName).toBe('dev')
  expect(await resumed(id)).toBe('ro')
})

test('/fork tras /rewind mantiene el agente actual y lo guarda', async () => {
  const h = make()
  h.switchAgent('ro')
  await run(h, 'uno')
  h.switchAgent('kyubi')
  await run(h, 'dos')
  h.switchAgent('ro')
  await h.rewind(secondPrompt(h), 'conversation')
  await run(h, '/fork')
  expect(h.agentName).toBe('ro')
  expect(await resumed(h.session.id)).toBe('ro')
})

test('el agente se guarda aunque el primer turno no termine', async () => {
  const h = make()
  h.switchAgent('ro')
  const events = h
    .submit('uno', new AbortController().signal)
    [Symbol.asyncIterator]()
  for (let i = 0; i < 3; i++) await events.next()
  await h.flush()
  expect(await resumed(h.session.id)).toBe('ro')
})

test('kyubi elegido gana a defaultAgent al retomar', async () => {
  const h = make({}, { defaultAgent: 'ro' })
  h.switchAgent('kyubi')
  await run(h, 'uno')
  expect(await resumed(h.session.id, { defaultAgent: 'ro' })).toBe('kyubi')
})

test('las tools que no siempre existen no cuentan como mal escritas', () => {
  const key = process.env.BRAVE_API_KEY
  delete process.env.BRAVE_API_KEY
  const h = make({
    agents: [primary('web', ['read', 'websearch', 'skill', 'agent', 'echo'])],
  })
  expect(() => h.switchAgent('web')).not.toThrow()
  if (key) process.env.BRAVE_API_KEY = key
})

test('un comodín que no encaja con nada es un error', () => {
  const h = make({ agents: [primary('mal', ['Read*'])] })
  expect(() => h.switchAgent('mal')).toThrow('Read*')
})

test('--agent vacío no se ignora en silencio', () => {
  expect(() => make({ agent: '' }, { defaultAgent: 'ro' })).toThrow(
    'No existe el agente',
  )
})

const reopened = async (h: Harness) => {
  await h.flush()
  return resumed(h.session.id)
}

test('/rewind al primer mensaje y cambiar de agente se guarda', async () => {
  const h = make()
  await run(h, 'uno')
  await h.rewind(h.session.messages()[0]!.id, 'conversation')
  h.switchAgent('ro')
  expect(await reopened(h)).toBe('ro')
})

test('/fork de una rama vacía guarda el agente actual', async () => {
  const h = make()
  await run(h, 'uno')
  h.switchAgent('ro')
  await h.rewind(h.session.messages()[0]!.id, 'conversation')
  await run(h, '/fork')
  expect(await reopened(h)).toBe('ro')
})

test('/rename en una sesión vacía guarda el agente', async () => {
  const h = make()
  h.switchAgent('ro')
  await run(h, '/rename plan')
  expect(await reopened(h)).toBe('ro')
})

test('una lista de tools ilegible o un límite no admitido no dan acceso a todo', async () => {
  const load = async (field: string) => {
    await Bun.write(
      join(dir, '.kyubi/agents/y.md'),
      `---\nname: y\nmode: primary\n${field}\n---\nx\n`,
    )
    return loadAgents(dir)
  }
  for (const field of [
    'tools:\n  write: false\n  bash: false',
    'tools: 1',
    'tools: false',
    'tools:',
  ])
    await expect(load(field)).rejects.toThrow('tools')
  await expect(load('disallowedTools: write')).rejects.toThrow(
    'disallowedTools',
  )
  await expect(load('permission:\n  edit: deny')).rejects.toThrow('permission')
  await expect(load('permissionMode: false')).rejects.toThrow('permissionMode')
})

test('un .md de agente que no se entiende es un error, no desaparece', async () => {
  const load = async (text: string) => {
    await Bun.write(join(dir, '.kyubi/agents/kyubi.md'), text)
    return loadAgents(dir)
  }
  const header = '---\nname: kyubi\nmode: primary\n'
  for (const text of [
    `${header}description: Solo lee: no escribe\ntools: [read]\n---\nx\n`,
    `${header}tools: *\n---\nx\n`,
    `\n${header}tools: [read]\n---\nx\n`,
    `${header}tools: [read]\n\nsin cerrar\n`,
    '---\n- tools\n---\nx\n',
  ])
    await expect(load(text)).rejects.toThrow('kyubi.md')
  await expect(load(`${header}Tools: [read]\n---\nx\n`)).rejects.toThrow(
    'Tools',
  )
})
