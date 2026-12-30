import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigSchema } from '../core/config'
import type { StreamRequest } from '../core/provider'
import { Harness } from '../harness'
import { MockProvider } from '../providers/mock'
import { builtinAgents, loadAgents } from './index'
import type { AgentDefinition } from './types'

const architect: AgentDefinition = {
  name: 'arquitecto',
  description: 'Diseña antes de programar',
  mode: 'primary',
  model: 'otro-modelo',
  tools: ['read', 'glob'],
  permissionMode: 'plan',
  systemPrompt: 'Eres un arquitecto.',
  source: 'project',
}

let dir: string
let requests: StreamRequest[]
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kyubi-agents-'))
  requests = []
})
afterEach(() => rm(dir, { recursive: true, force: true }))

function harness() {
  return new Harness({
    config: ConfigSchema.parse({ provider: 'mock' }),
    cwd: dir,
    provider: new MockProvider((req) => {
      requests.push(req)
      return { text: 'vale' }
    }),
    agents: [...builtinAgents, architect],
  })
}

const run = async (h: Harness, text: string) => {
  await Array.fromAsync(h.submit(text, new AbortController().signal))
  return requests.at(-1)!
}
const names = (req: StreamRequest) => req.tools.map((tool) => tool.name)

test('el agente principal añade su prompt y cambia modelo, tools y modo', async () => {
  const h = harness()
  h.switchAgent('arquitecto')
  const req = await run(h, 'hola')
  expect(req.system).toContain('Eres un asistente de programación.')
  expect(req.system).toContain('Eres un arquitecto.')
  expect(req.model).toBe('otro-modelo')
  expect(names(req).sort()).toEqual(['glob', 'read'])
  expect(h.permissions.mode).toBe('plan')
})

test('al volver a kyubi se recuperan el modelo, el modo y la conversación', async () => {
  const h = harness()
  h.permissions.mode = 'acceptEdits'
  await run(h, 'primero')
  h.switchAgent('arquitecto')
  h.switchAgent('kyubi')
  const req = await run(h, 'segundo')
  expect(req.model).toBe('mock')
  expect(req.system).not.toContain('arquitecto')
  expect(names(req)).toContain('write')
  expect(h.permissions.mode).toBe('acceptEdits')
  expect(req.messages.length).toBeGreaterThan(1)
})

test('solo se alternan los agentes principales y no se lanzan como subagentes', async () => {
  const h = harness()
  expect(h.primaryAgents.map((a) => a.name)).toEqual(['kyubi', 'arquitecto'])
  const req = await run(h, 'hola')
  const agent = req.tools.find((tool) => tool.name === 'agent')!
  expect(agent.description).toContain('explore')
  expect(agent.description).not.toContain('arquitecto')
  h.cycleAgent()
  expect(h.agentName).toBe('arquitecto')
  h.cycleAgent()
  expect(h.agentName).toBe('kyubi')
  expect(() => h.switchAgent('explore')).toThrow('No existe el agente')
})

test('/clear mantiene el agente elegido', async () => {
  const h = harness()
  await run(h, '/agents arquitecto')
  h.clear()
  expect((await run(h, 'hola')).system).toContain('Eres un arquitecto.')
})

test('el frontmatter admite mode y permissionMode y rechaza valores raros', async () => {
  const write = (body: string) =>
    Bun.write(
      join(dir, '.kyubi/agents/a.md'),
      `---\nname: a\n${body}\n---\nx\n`,
    )
  await write('mode: primary\npermissionMode: plan')
  const a = (await loadAgents(dir)).find((agent) => agent.name === 'a')
  expect(a).toMatchObject({ mode: 'primary', permissionMode: 'plan' })
  await write('mode: primry')
  await expect(loadAgents(dir)).rejects.toThrow('mode')
  await write('mode: primary\npermissionMode: planificar')
  await expect(loadAgents(dir)).rejects.toThrow('permissionMode')
})

test('un kyubi.md propio se aplica desde el arranque', async () => {
  await Bun.write(
    join(dir, '.kyubi/agents/kyubi.md'),
    '---\nname: kyubi\nmode: primary\ntools: [read]\npermissionMode: plan\n---\nSOLO LECTURA\n',
  )
  const h = new Harness({
    config: ConfigSchema.parse({ provider: 'mock' }),
    cwd: dir,
    provider: new MockProvider((req) => {
      requests.push(req)
      return { text: 'vale' }
    }),
    agents: await loadAgents(dir),
  })
  const req = await run(h, 'hola')
  expect(names(req)).toEqual(['read'])
  expect(req.system).toContain('SOLO LECTURA')
  expect(h.permissions.mode).toBe('plan')
})

test('un provider desconocido en un subagente no deja worktrees huérfanos', async () => {
  const git = (...args: string[]) =>
    Bun.spawnSync(
      ['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
      {
        cwd: dir,
      },
    ).stdout.toString()
  git('init', '-q')
  git('commit', '-q', '--allow-empty', '-m', 'inicio')
  const input = { type: 'w', description: 'd', prompt: 'p' }
  const h = new Harness({
    config: ConfigSchema.parse({ provider: 'mock' }),
    cwd: dir,
    provider: new MockProvider([
      { toolCalls: [{ name: 'agent', input }] },
      { text: 'ok' },
    ]),
    agents: [
      {
        name: 'w',
        description: 'd',
        systemPrompt: 's',
        model: 'otro/modelo',
        isolation: 'worktree',
        source: 'project',
      },
    ],
  })
  await Array.fromAsync(h.submit('go', new AbortController().signal))
  expect(git('worktree', 'list').trim().split('\n')).toHaveLength(1)
})

test('un agente con permissionMode plan no escribe como subagente', async () => {
  const input = { type: 'planificador', description: 'd', prompt: 'p' }
  const h = new Harness({
    config: ConfigSchema.parse({ provider: 'mock' }),
    cwd: dir,
    provider: new MockProvider((req) => {
      requests.push(req)
      return requests.length === 1
        ? { toolCalls: [{ name: 'agent', input }] }
        : { text: 'vale' }
    }),
    agents: [
      { ...architect, name: 'planificador', mode: 'all', tools: undefined },
    ],
  })
  await run(h, 'hola')
  expect(names(requests[1]!)).toContain('read')
  expect(names(requests[1]!)).not.toContain('write')
  expect(names(requests[1]!)).not.toContain('bash')
})

test('cambiar de agente no pierde los mensajes en cola', async () => {
  const h = harness()
  h.enqueue('pendiente')
  h.switchAgent('arquitecto')
  const req = await run(h, 'hola')
  expect(JSON.stringify(requests)).toContain('pendiente')
  expect(req).toBeDefined()
})

test('--mode y --model mandan sobre un kyubi.md propio al arrancar', async () => {
  await Bun.write(
    join(dir, '.kyubi/agents/kyubi.md'),
    '---\nname: kyubi\nmode: primary\nmodel: del-agente\npermissionMode: acceptEdits\n---\nx\n',
  )
  const cli = join(import.meta.dir, '../cli.ts')
  const output = (...args: string[]) =>
    Bun.spawnSync([process.execPath, cli, '--provider', 'mock', ...args], {
      cwd: dir,
      env: { ...process.env, KYUBI_HOME: join(dir, '.home') },
    }).stdout.toString()
  expect(output('--mode', 'plan', '-p', '/mode')).toContain('Modo actual: plan')
  expect(output('--model', 'pedido', '-p', '/model')).toContain(
    'Modelo actual: mock/pedido',
  )
})
