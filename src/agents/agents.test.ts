import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigSchema } from '../core/config.ts'
import type { AgentEvent } from '../core/events.ts'
import type { StreamRequest } from '../core/provider.ts'
import { messageText } from '../core/types.ts'
import { Harness } from '../harness.ts'
import { MockProvider, type MockTurn } from '../providers/mock.ts'
import { listSessions } from '../session/manager.ts'
import { loadAgents } from './index.ts'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kyubi-agents-'))
  await Bun.write(join(dir, 'notas.md'), 'El login está en src/auth.ts')
})
afterEach(() => rm(dir, { recursive: true, force: true }))

// Guion que distingue al agente principal de los subagentes por su system prompt
function script(req: StreamRequest): MockTurn {
  const last = req.messages.at(-1)!
  const isSub = req.system.includes('subagente')
  const result = last.content.find((b) => b.type === 'tool_result')
  if (isSub) {
    if (!result)
      return { toolCalls: [{ name: 'read', input: { path: 'notas.md' } }] }
    return { text: `Resumen: ${result.content.split('\n')[1]}` }
  }
  if (!result) {
    return {
      toolCalls: [
        {
          name: 'agent',
          input: {
            type: 'explore',
            description: 'buscar login',
            prompt: '¿Dónde está el login?',
          },
        },
        {
          name: 'agent',
          input: {
            type: 'explore',
            description: 'buscar otra vez',
            prompt: '¿Dónde está el login?',
          },
        },
      ],
    }
  }
  return { text: 'El subagente lo encontró' }
}

test('el agente principal delega en subagentes y usa su resumen', async () => {
  const provider = new MockProvider(script)
  const h = new Harness({
    config: ConfigSchema.parse({ provider: 'mock' }),
    cwd: dir,
    provider,
  })
  const events: AgentEvent[] = []
  for await (const ev of h.submit(
    '¿dónde está el login?',
    new AbortController().signal,
  ))
    events.push(ev)
  await h.flush()

  // El resultado de la tool `agent` es el resumen final del subagente
  const results = h.agent.messages[2]!.content
  expect(results).toHaveLength(2)
  expect(results[0]).toMatchObject({
    type: 'tool_result',
    content: expect.stringContaining(
      'Resumen: 1\tEl login está en src/auth.ts',
    ),
  })
  expect(messageText(h.agent.messages.at(-1)!)).toBe('El subagente lo encontró')

  // Los eventos de los subagentes llegan con su agentId y el del padre
  const subTools = events.filter(
    (e) => e.type === 'tool_start' && e.parentAgentId === 'main',
  )
  expect(subTools.map((e) => e.type === 'tool_start' && e.name)).toEqual([
    'read',
    'read',
  ])

  // El subagente no tenía la tool `agent` ni las que no están en su lista
  const subRequest = provider.requests.find((r) =>
    r.system.includes('subagente'),
  )!
  expect(subRequest.tools.map((t) => t.name).sort()).toEqual([
    'glob',
    'grep',
    'read',
    'webfetch',
  ])

  // Las transcripciones de subagentes no salen en el listado de sesiones
  expect((await listSessions(dir)).map((s) => s.id)).toEqual([h.session.id])
})

test('carga subagentes definidos en .kyubi/agents', async () => {
  await Bun.write(
    join(dir, '.kyubi/agents/reviewer.md'),
    '---\ndescription: Revisa cambios\ntools: read, grep\nmodel: mini\n---\nEres un revisor.',
  )
  const reviewer = (await loadAgents(dir)).find((a) => a.name === 'reviewer')
  expect(reviewer).toEqual({
    name: 'reviewer',
    description: 'Revisa cambios',
    tools: ['read', 'grep'],
    model: 'mini',
    systemPrompt: 'Eres un revisor.',
    source: 'project',
  })
})
