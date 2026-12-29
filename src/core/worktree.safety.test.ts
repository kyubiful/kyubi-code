import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadAgents } from '../agents/index'
import { Harness } from '../harness'
import { MockProvider, type MockTurn } from '../providers/mock'
import { ConfigSchema } from './config'
import {
  commitWorktree,
  createWorktree,
  currentWorktree,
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
  dir = await realpath(await mkdtemp(join(tmpdir(), 'kyubi-safety-')))
  git('init', '-q', '-b', 'main')
  await Bun.write(join(dir, 'app.txt'), 'original\n')
  await Bun.write(join(dir, '.gitignore'), '.env\nnode_modules/\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'inicio')
})
afterEach(() => rm(dir, { recursive: true, force: true }))

test('los archivos nuevos cuentan aunque status.showUntrackedFiles=no', async () => {
  git('config', 'status.showUntrackedFiles', 'no')
  const worktree = await createWorktree(dir, 'untracked')
  await Bun.write(join(worktree.path, 'new.txt'), 'trabajo\n')
  expect(commitWorktree(worktree, 'm').changed).toBe(true)
})

test('no se borra un worktree con un archivo ignorado nuevo o editado', async () => {
  await Bun.write(join(dir, '.env'), 'CLAVE=1')
  await Bun.write(join(dir, '.worktreeinclude'), '.env\n')
  const worktree = await createWorktree(dir, 'ignored')
  await Bun.write(join(worktree.path, '.env'), 'CLAVE=2')
  expect(commitWorktree(worktree, 'm').changed).toBe(false)
  expect(removeWorktree(worktree)).toBe(false)
  expect(await Bun.file(join(worktree.path, '.env')).text()).toBe('CLAVE=2')
})

test('una copia de .worktreeinclude sin tocar no impide borrar', async () => {
  await Bun.write(join(dir, '.env'), 'CLAVE=1')
  await Bun.write(join(dir, '.worktreeinclude'), '.env\n')
  const worktree = await createWorktree(dir, 'clean')
  expect(removeWorktree(worktree)).toBe(true)
  expect(existsSync(worktree.path)).toBe(false)
  expect(git('branch', '--list', worktree.branch)).toBe('')
})

test('.worktreeinclude admite enlaces simbólicos a directorios', async () => {
  await mkdir(join(dir, 'node_modules/.store/pkg'), { recursive: true })
  await Bun.write(join(dir, 'node_modules/.store/pkg/i.js'), '1')
  await symlink('.store/pkg', join(dir, 'node_modules/pkg'))
  await Bun.write(join(dir, '.worktreeinclude'), 'node_modules/\n')
  const worktree = await createWorktree(dir, 'links')
  expect(existsSync(join(worktree.path, 'node_modules/pkg/i.js'))).toBe(true)
  expect(removeWorktree(worktree)).toBe(true)
})

test('.worktreeinclude: un enlace relativo a un archivo no queda roto', async () => {
  await Bun.write(join(dir, '.gitignore'), '.env\n.env.dev\n')
  git('commit', '-q', '-am', 'ignora .env.dev')
  await Bun.write(join(dir, '.env.dev'), 'CLAVE=1')
  await symlink('.env.dev', join(dir, '.env'))
  await Bun.write(join(dir, '.worktreeinclude'), '.env\n')
  const worktree = await createWorktree(dir, 'enlace')
  expect(await Bun.file(join(worktree.path, '.env')).text()).toBe('CLAVE=1')
  expect(removeWorktree(worktree)).toBe(true)
})

test('un worktree creado desde otro mergea en él', async () => {
  const parent = await createWorktree(dir, 'parent')
  const child = await createWorktree(parent.path, 'child')
  expect(currentWorktree(child.path)?.root).toBe(parent.path)
})

test('se puede reutilizar el nombre tras git worktree remove', async () => {
  const worktree = await createWorktree(dir, 'otra')
  git('worktree', 'remove', worktree.path)
  await createWorktree(dir, 'otra')
  expect(existsSync(join(worktree.path, '.git'))).toBe(true)
})

test('-w con nombre vacío se rechaza', () => {
  const cli = join(import.meta.dir, '../cli.ts')
  const result = Bun.spawnSync(
    [process.execPath, cli, '-w', '', '-p', 'hola', '--provider', 'mock'],
    { cwd: dir, env: { ...process.env, KYUBI_HOME: join(dir, '.home') } },
  )
  expect(result.exitCode).toBe(1)
  expect(result.stderr.toString()).toContain('Nombre de worktree no válido')
})

test('un isolation desconocido en el frontmatter es un error', async () => {
  await Bun.write(
    join(dir, '.kyubi/agents/a.md'),
    '---\nname: a\nisolation: worktre\n---\nhola\n',
  )
  expect(loadAgents(dir)).rejects.toThrow('isolation')
})

const harness = (cwd: string, steps: MockTurn[] = []) =>
  new Harness({
    config: ConfigSchema.parse({
      provider: 'mock',
      permissions: { allow: ['enter_worktree'] },
    }),
    cwd,
    provider: new MockProvider(() => steps.shift()!),
  })

test('/fork sigue en el worktree y /clear vuelve a la carpeta original', async () => {
  const h = harness(dir, [
    { toolCalls: [{ name: 'enter_worktree', input: { name: 'charla' } }] },
    { text: 'dentro' },
  ])
  await Array.fromAsync(h.submit('entra', new AbortController().signal))
  h.fork()
  expect(h.workdir).toBe(join(dir, '.kyubi/worktrees/charla'))
  h.clear()
  expect(h.workdir).toBe(dir)
  await h.flush()
})

test('/worktree con un argumento desconocido no hace commit', async () => {
  const worktree = await createWorktree(dir, 'argumento')
  await Bun.write(join(worktree.path, 'nuevo.txt'), 'pendiente')
  const h = harness(worktree.path)
  await Array.fromAsync(
    h.submit('/worktree bogus', new AbortController().signal),
  )
  await h.flush()
  expect(
    Bun.spawnSync(['git', 'status', '--porcelain'], {
      cwd: worktree.path,
    }).stdout.toString(),
  ).toContain('nuevo.txt')
})

test('/worktree muestra los cambios sin hacer commit', async () => {
  const worktree = await createWorktree(dir, 'estado')
  await Bun.write(join(worktree.path, 'app.txt'), 'cambiado\n')
  await Bun.write(join(worktree.path, 'nuevo.txt'), 'pendiente')
  const run = (...args: string[]) =>
    Bun.spawnSync(['git', ...args], { cwd: worktree.path }).stdout.toString()
  const head = run('rev-parse', 'HEAD')
  const h = harness(worktree.path)
  const events = await Array.fromAsync(
    h.submit('/worktree', new AbortController().signal),
  )
  await h.flush()

  expect(JSON.stringify(events)).toContain(' M app.txt')
  expect(JSON.stringify(events)).toContain('?? nuevo.txt')
  expect(run('rev-parse', 'HEAD')).toBe(head)
  expect(run('status', '--porcelain')).toContain('nuevo.txt')
})
