import { afterEach, beforeEach, expect, test } from 'bun:test'
import { chmod, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Harness } from '../harness'
import { HookRunner } from '../hooks/runner'
import { MockProvider, type MockTurn } from '../providers/mock'
import { applyFileChange, resolvePath } from '../tools/fs'
import type { StreamRequest } from './provider'
import { ConfigSchema } from './config'
import {
  commitWorktree,
  createWorktree,
  currentWorktree,
  mergeWorktree,
  removeWorktree,
} from './worktree'

let dir: string
const git = (...args: string[]) =>
  Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd: dir,
  })
    .stdout.toString()
    .trim()

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'kyubi-worktree-')))
  git('init', '-q', '-b', 'main')
  await Bun.write(join(dir, 'app.txt'), 'original\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'inicio')
})
afterEach(() => rm(dir, { recursive: true, force: true }))

test('crear, commitear y mergear un worktree', async () => {
  const worktree = await createWorktree(dir, 'feature')
  expect(worktree.path).toBe(join(dir, '.kyubi/worktrees/feature'))
  await Bun.write(join(worktree.path, 'app.txt'), 'cambiado\n')
  expect(await Bun.file(join(dir, 'app.txt')).text()).toBe('original\n') // el principal no cambia
  expect(git('status', '--porcelain')).toBe('') // .kyubi/worktrees está excluido

  expect(currentWorktree(worktree.path)?.branch).toBe('worktree-feature')
  expect(commitWorktree(worktree, 'cambio').changed).toBe(true)
  mergeWorktree(worktree)
  expect(await Bun.file(join(dir, 'app.txt')).text()).toBe('cambiado\n')
})

test('dos subagentes editan el mismo archivo en worktrees distintos sin conflicto', async () => {
  // Cada subagente escribe su nombre en app.txt; el principal lanza dos a la vez
  const script = (req: StreamRequest): MockTurn => {
    const last = req.messages.at(-1)!
    const result = last.content.find((b) => b.type === 'tool_result')
    if (req.system.includes('subagente')) {
      if (result) return { text: 'hecho' }
      const prompt = last.content.find((b) => b.type === 'text')
      const who = prompt?.type === 'text' ? prompt.text : '?'
      return {
        toolCalls: [
          { name: 'write', input: { path: 'app.txt', content: `${who}\n` } },
        ],
      }
    }
    if (result) return { text: 'listo' }
    return {
      toolCalls: ['A', 'B'].map((who) => ({
        name: 'agent',
        input: {
          type: 'general',
          description: `versión ${who}`,
          prompt: who,
          isolation: 'worktree',
        },
      })),
    }
  }
  const h = new Harness({
    config: ConfigSchema.parse({
      provider: 'mock',
      permissions: { mode: 'acceptEdits' },
    }),
    cwd: dir,
    provider: new MockProvider(script),
  })
  await Array.fromAsync(
    h.submit('prueba dos versiones', new AbortController().signal),
  )
  await h.flush()

  expect(await Bun.file(join(dir, 'app.txt')).text()).toBe('original\n')
  const branches = git(
    'for-each-ref',
    '--format=%(refname:short)',
    'refs/heads/worktree-*',
  ).split('\n')
  expect(branches).toHaveLength(2)
  const contents = branches
    .map((branch) => git('show', `${branch}:app.txt`))
    .sort()
  expect(contents).toEqual(['A', 'B'])
  const results = h.agent.messages[2]!.content
  expect(results[0]).toMatchObject({
    content: expect.stringContaining('git merge worktree-agent-'),
  })
})

test('rechaza nombres que salen de la carpeta de worktrees', async () => {
  for (const name of ['../fuera', 'a/b', '..', '']) {
    expect(createWorktree(dir, name)).rejects.toThrow('no válido')
  }
})

test('si el commit falla, el worktree y sus cambios se conservan', async () => {
  const hook = join(dir, '.git/hooks/pre-commit')
  await Bun.write(hook, '#!/bin/sh\nexit 1\n')
  await chmod(hook, 0o755)
  const worktree = await createWorktree(dir, 'roto')
  await Bun.write(join(worktree.path, 'nuevo.txt'), 'trabajo\n')
  expect(() => commitWorktree(worktree, 'cambio')).toThrow('siguen ahí')
  removeWorktree(worktree) // sin --force no borra un worktree con cambios
  expect(await Bun.file(join(worktree.path, 'nuevo.txt')).exists()).toBe(true)
})

test('funciona cuando el proyecto ya es un worktree', async () => {
  const outer = await createWorktree(dir, 'fuera')
  const inner = await createWorktree(outer.path, 'dentro')
  expect(inner.path).toBe(join(dir, '.kyubi/worktrees/dentro')) // no anidado
  expect(inner.root).toBe(outer.path) // pero parte de él y se mergea en él
  expect(inner.main).toBe(dir)
  expect(git('-C', outer.path, 'status', '--porcelain')).toBe('')
})

test('un subagente aislado no puede escribir en el repo principal', async () => {
  const worktree = await createWorktree(dir, 'aislado')
  const ctx = {
    cwd: worktree.path,
    protectedRoot: worktree.root,
    signal: new AbortController().signal,
    agentId: 'test',
  }
  for (const path of [join(dir, 'app.txt'), '../../../app.txt']) {
    const result = applyFileChange(resolvePath(path, ctx), 'pisado', ctx)
    expect(result).rejects.toThrow('repo principal')
  }
  await applyFileChange(resolvePath('app.txt', ctx), 'propio', ctx)
  expect(await Bun.file(join(dir, 'app.txt')).text()).toBe('original\n')
})

test('los hooks del worktree se ejecutan en él', async () => {
  const worktree = await createWorktree(dir, 'hooks')
  const hooks = new HookRunner(
    {
      PostToolUse: [
        { command: 'echo "$PWD|$KYUBI_PROJECT_DIR"', timeoutMs: 5_000 },
      ],
    },
    dir,
    () => 's',
  )
  const result = await hooks.at(worktree.path).run({
    event: 'PostToolUse',
    toolName: 'write',
    input: {},
    result: '',
    isError: false,
  })
  expect(result.additionalContext).toBe(`${worktree.path}|${dir}`)
})

test('el harness aísla al subagente: ni escribe fuera ni mueve sus hooks', async () => {
  const log = join(dir, '.git', 'hooks.log')
  const script = (req: StreamRequest): MockTurn => {
    const done = req.messages
      .at(-1)!
      .content.some((b) => b.type === 'tool_result')
    if (done) return { text: 'listo' }
    if (req.system.includes('subagente')) {
      const path = join(dir, 'app.txt')
      return {
        toolCalls: [{ name: 'write', input: { path, content: 'pisado' } }],
      }
    }
    const input = {
      type: 'general',
      description: 'pisar',
      prompt: 'pisa',
      isolation: 'worktree',
    }
    return { toolCalls: [{ name: 'agent', input }] }
  }
  const h = new Harness({
    config: ConfigSchema.parse({
      provider: 'mock',
      permissions: { mode: 'acceptEdits', allow: ['agent'] },
      hooks: {
        PreToolUse: [{ matcher: 'write', command: `pwd >> "${log}"` }],
      },
    }),
    cwd: dir,
    provider: new MockProvider(script),
  })
  await Array.fromAsync(h.submit('pisa', new AbortController().signal))
  await h.flush()

  expect(await Bun.file(join(dir, 'app.txt')).text()).toBe('original\n')
  expect(await Bun.file(log).text()).toContain('/.kyubi/worktrees/agent-')
})

test('entra en un worktree en mitad de la conversación y vuelve sin mergear', async () => {
  const steps: MockTurn[] = [
    { toolCalls: [{ name: 'enter_worktree', input: { name: 'charla' } }] },
    {
      toolCalls: [
        { name: 'write', input: { path: 'app.txt', content: 'en worktree' } },
      ],
    },
    { toolCalls: [{ name: 'exit_worktree', input: {} }] },
    { text: 'listo' },
  ]
  const h = new Harness({
    config: ConfigSchema.parse({
      provider: 'mock',
      permissions: {
        mode: 'acceptEdits',
        allow: ['enter_worktree', 'exit_worktree'],
      },
    }),
    cwd: dir,
    provider: new MockProvider(() => steps.shift()!),
  })
  await Array.fromAsync(
    h.submit('usa un worktree', new AbortController().signal),
  )
  await h.flush()

  expect(await Bun.file(join(dir, 'app.txt')).text()).toBe('original\n')
  expect(git('show', 'worktree-charla:app.txt')).toBe('en worktree')
  expect(h.workdir).toBe(dir)
})

test('isolation: worktree en la definición del subagente lo aísla', async () => {
  const script = (req: StreamRequest): MockTurn => {
    const done = req.messages
      .at(-1)!
      .content.some((b) => b.type === 'tool_result')
    if (done) return { text: 'listo' }
    if (req.system.includes('Eres un refactor')) {
      return {
        toolCalls: [
          { name: 'write', input: { path: 'app.txt', content: 'aislado' } },
        ],
      }
    }
    const input = { type: 'refactor', description: 'cambiar', prompt: 'cambia' }
    return { toolCalls: [{ name: 'agent', input }] }
  }
  const h = new Harness({
    config: ConfigSchema.parse({
      provider: 'mock',
      permissions: { mode: 'acceptEdits', allow: ['agent'] },
    }),
    cwd: dir,
    provider: new MockProvider(script),
    agents: [
      {
        name: 'refactor',
        description: 'Refactoriza',
        systemPrompt: 'Eres un refactor.',
        isolation: 'worktree',
        source: 'project',
      },
    ],
  })
  await Array.fromAsync(h.submit('refactoriza', new AbortController().signal))
  await h.flush()

  expect(await Bun.file(join(dir, 'app.txt')).text()).toBe('original\n')
})

test('reutilizar un worktree no olvida sus commits sin mergear', async () => {
  const first = await createWorktree(dir, 'otra')
  await Bun.write(join(first.path, 'app.txt'), 'pendiente\n')
  commitWorktree(first, 'pendiente')
  const again = await createWorktree(dir, 'otra')
  expect(commitWorktree(again, 'nada').changed).toBe(true)
})

test('.worktreeinclude copia solo lo que además está en .gitignore', async () => {
  await Bun.write(join(dir, '.gitignore'), '.env\n.kyubi/config.json\n')
  git('add', '.gitignore')
  git('commit', '-q', '-m', 'ignorados')
  await Bun.write(join(dir, '.env'), 'CLAVE=1')
  await Bun.write(join(dir, '.kyubi/config.json'), '{}')
  await Bun.write(join(dir, 'suelto.txt'), 'sin ignorar')
  await Bun.write(
    join(dir, '.worktreeinclude'),
    '.env\n.kyubi/config.json\nsuelto.txt\n',
  )
  const worktree = await createWorktree(dir, 'copia')
  const exists = (file: string) => Bun.file(join(worktree.path, file)).exists()
  expect(await exists('.env')).toBe(true)
  expect(await exists('.kyubi/config.json')).toBe(true)
  expect(await exists('suelto.txt')).toBe(false)
  expect(commitWorktree(worktree, 'nada').changed).toBe(false)
})
