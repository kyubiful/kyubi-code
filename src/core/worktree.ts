// Git worktrees: una copia de trabajo extra del mismo repo, en su propia rama.
// El agente trabaja ahí sin pisar tu working tree. Luego decides si mergear o borrar
//
//   .kyubi/worktrees/<nombre>   rama worktree-<nombre>
//
// Siempre cuelgan del repo principal, también si se crean desde otro worktree.
// Lo que liste .worktreeinclude (y esté en .gitignore) se copia a cada uno nuevo
import { appendFile, copyFile, mkdir } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { projectRoot } from './paths'

export type Worktree = {
  name: string
  path: string
  branch: string
  base: string
  root: string // checkout desde el que se creó: de él parte y a él se mergea
  main: string // raíz del repo principal
}

export async function createWorktree(
  cwd: string,
  name: string,
): Promise<Worktree> {
  // El nombre forma parte de una ruta: nada de `/` ni `..`
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) {
    throw new Error(
      `Nombre de worktree no válido: "${name}" (usa letras, números, - y _)`,
    )
  }

  const root = projectRoot(cwd)
  if (git(root, ['rev-parse', '--is-inside-work-tree']).code !== 0) {
    throw new Error('Los worktrees necesitan un repositorio git inicializado')
  }
  const main = mainRoot(root)
  const path = join(main, '.kyubi', 'worktrees', name)
  // TODO: Posibilidad de hacer customizable el nombre del worktree
  const branch = `worktree-${name}`
  await ignoreWorktrees(root)

  if (await Bun.file(join(path, '.git')).exists()) {
    // Ya existía (ej: `kyubi --worktree x` por segunda vez): se reutiliza
    // La base es el ancestro común: así sus commits sin mergear cuentan como cambios
    return { name, path, branch, base: mergeBase(path, root), root, main }
  }

  const base = git(root, ['rev-parse', 'HEAD'])
  if (base.code !== 0)
    throw new Error('El repositorio necesita al menos un commit')

  const add = git(root, ['worktree', 'add', '-b', branch, path, 'HEAD'])
  if (add.code !== 0) throw new Error(`git worktree add falló: ${add.err}`)
  await copyIncluded(main, path)
  return { name, path, branch, base: base.out, root, main }
}

// Hace commit de lo pendiente y dice si la rama tiene commits nuevos respecto a la base.
// Si git falla (ej: un hook pre-commit) lanza un error: nunca se da por "sin cambios"
// porque entonces se borraría el worktree con el trabajo dentro
export function commitWorktree(
  worktree: Worktree,
  message: string,
): { changed: boolean; stat: string } {
  const run = (args: string[]) => {
    const result = git(worktree.path, args)
    if (result.code !== 0)
      throw new Error(
        `git falló en ${worktree.path}. Los cambios siguen ahí\n${result.err || result.out}`,
      )
    return result.out
  }
  // Porcelain es la salida de `git status` en formato fácil de parsear: si hay algo, devuelve líneas
  if (run(['status', '--porcelain'])) {
    run(['add', '-A'])
    run([
      '-c',
      'user.name=kyubi',
      '-c',
      'user.email=kyubi@localhost',
      'commit',
      '-q',
      '-m',
      message,
    ])
  }
  const changed = run(['rev-parse', 'HEAD']) !== worktree.base
  return { changed, stat: run(['diff', '--stat', `${worktree.base}..HEAD`]) }
}

export function removeWorktree(worktree: Worktree): void {
  const removed = git(worktree.root, ['worktree', 'remove', worktree.path])
  if (removed.code === 0) {
    git(worktree.root, ['branch', '-D', worktree.branch])
  }
}

// Mergea la rama del worktree en la rama actual del repo principal
export function mergeWorktree(worktree: Worktree): string {
  const result = git(worktree.root, ['merge', '--no-edit', worktree.branch])
  if (result.code !== 0)
    throw new Error(`git merge falló:\n${result.err}\n${result.out}`)
  return result.out
}

// El checkout principal: la carpeta que contiene el .git común a todos los worktrees
function mainRoot(root: string): string {
  const common = resolve(root, git(root, ['rev-parse', '--git-common-dir']).out)
  return basename(common) === '.git' ? dirname(common) : root
}

// Un worktree solo trae lo que está en git. Aquí se copian los archivos ignorados
// (.env, KYUBI.md, .kyubi/config.json...) que coincidan con .worktreeinclude
async function copyIncluded(main: string, path: string) {
  const include = join(main, '.worktreeinclude')
  if (!(await Bun.file(include).exists())) return
  const found = git(main, [
    'ls-files',
    '--others',
    '--ignored',
    `--exclude-from=${include}`,
    '-z',
  ]).out
  for (const file of found.split('\0').filter(Boolean)) {
    if (file.startsWith('.kyubi/worktrees/')) continue
    // Solo si el worktree también lo ignora: si no, acabaría en un commit
    if (git(path, ['check-ignore', '-q', '--', file]).code !== 0) continue
    await mkdir(dirname(join(path, file)), { recursive: true })
    await copyFile(join(main, file), join(path, file))
  }
}

// Que git no vea .kyubi/worktrees como archivos nuevos del repo principal
async function ignoreWorktrees(root: string) {
  // --git-common-dir: si el proyecto ya es un worktree, info/ está en el repo principal
  const common = git(root, ['rev-parse', '--git-common-dir']).out
  const exclude = join(resolve(root, common), 'info', 'exclude')
  await mkdir(dirname(exclude), { recursive: true })
  const file = Bun.file(exclude)
  const current = (await file.exists()) ? await file.text() : ''
  if (!current.includes('.kyubi/worktrees/')) {
    await appendFile(
      exclude,
      `${current.endsWith('\n') || !current ? '' : '\n'}.kyubi/worktrees/\n`,
    )
  }
}

function git(cwd: string, args: string[]) {
  const result = Bun.spawnSync(['git', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  })

  return {
    code: result.exitCode,
    out: result.stdout.toString().trim(),
    err: result.stderr.toString().trim(),
  }
}

// Si el cwd está dentro de un worktree de kyubi (`kyubi --worktree x`), lo devuelve
export function currentWorktree(cwd: string): Worktree | null {
  const path = projectRoot(cwd)
  const match = /^(.*)\/\.kyubi\/worktrees\/([^/]+)$/.exec(path)
  if (!match) return null
  const [, root, name] = match as unknown as [string, string, string]
  const base = mergeBase(path, root)
  return { name, path, branch: `worktree-${name}`, base, root, main: root }
}

function mergeBase(path: string, root: string): string {
  return git(path, ['merge-base', 'HEAD', git(root, ['rev-parse', 'HEAD']).out])
    .out
}
