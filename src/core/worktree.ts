// Git worktrees: una copia de trabajo extra del mismo repo, en su propia rama.
// El agente trabaja ahí sin pisar tu working tree. Luego decides si mergear o borrar
//
//   .kyubi/worktrees/<nombre>   rama worktree-<nombre>
//
// Siempre cuelgan del repo principal, también si se crean desde otro worktree.
// Lo que liste .worktreeinclude (y esté en .gitignore) se copia a cada uno nuevo
import {
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs'
import {
  appendFile,
  copyFile,
  lstat,
  mkdir,
  readlink,
  stat,
  symlink,
} from 'node:fs/promises'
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
    const creator = creatorOf(path, branch, main)
    return {
      name,
      path,
      branch,
      base: baseFrom(path, creator, main),
      root: creator,
      main,
    }
  }

  const base = git(root, ['rev-parse', 'HEAD'])
  if (base.code !== 0)
    throw new Error('El repositorio necesita al menos un commit')

  // La rama puede seguir ahí si el worktree se borró a mano: se recupera
  const exists =
    git(root, ['rev-parse', '-q', '--verify', `refs/heads/${branch}`]).code ===
    0
  const add = git(
    root,
    exists
      ? ['worktree', 'add', path, branch]
      : ['worktree', 'add', '-b', branch, path, 'HEAD'],
  )
  if (add.code !== 0) throw new Error(`git worktree add falló: ${add.err}`)
  // Se recuerda desde dónde se creó: ahí se mergea
  git(root, ['config', rootKey(branch), root])
  await copyIncluded(main, path)
  return {
    name,
    path,
    branch,
    base: exists ? mergeBase(path, root) : base.out,
    root,
    main,
  }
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
  if (run(['status', '--porcelain', '--untracked-files=all'])) {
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

// Lo que hay en el worktree, sin tocar nada: commits propios y cambios pendientes
export function worktreeStatus({ path, base }: Worktree): string {
  const run = (args: string[]) => {
    const result = git(path, args)
    if (result.code !== 0)
      throw new Error(`git falló en ${path}\n${result.err || result.out}`)
    return result.out
  }
  const committed = run(['diff', '--stat', `${base}..HEAD`])
  const pending = run(['status', '--short', '--untracked-files=all'])
  return (
    [
      committed && `Commiteado:\n${committed}`,
      pending && `Sin commitear:\n${pending}`,
    ]
      .filter(Boolean)
      .join('\n') || 'Sin cambios'
  )
}

// Borra el worktree y su rama. Devuelve false si lo conserva: git no protege
// los archivos ignorados, así que se miran aquí
export function removeWorktree(worktree: Worktree): boolean {
  if (hasOwnIgnoredFiles(worktree)) return false
  const cwd = existsSync(worktree.root) ? worktree.root : worktree.main
  if (git(cwd, ['worktree', 'remove', worktree.path]).code !== 0) return false
  // -d y no -D: nunca se pierden commits sin mergear
  git(cwd, ['branch', '-d', worktree.branch])
  return true
}

// ¿Hay archivos ignorados que se perderían? Las copias sin tocar no cuentan
function hasOwnIgnoredFiles({ path, main }: Worktree): boolean {
  const status = git(path, [
    'status',
    '--porcelain',
    '--ignored',
    '--untracked-files=all',
    '-z',
  ])
  if (status.code !== 0) return true
  return status.out
    .split('\0')
    .filter((entry) => entry.startsWith('!! '))
    .some(
      (entry) =>
        !sameFile(join(path, entry.slice(3)), join(main, entry.slice(3))),
    )
}

function sameFile(a: string, b: string): boolean {
  try {
    if (lstatSync(a).isSymbolicLink())
      return (
        lstatSync(b).isSymbolicLink() &&
        (readlinkSync(a) === readlinkSync(b) ||
          realpathSync(a) === realpathSync(b))
      )
    // `b` puede ser un enlace: de él se copió el contenido
    return statSync(b).isFile() && readFileSync(a).equals(readFileSync(b))
  } catch {
    return false
  }
}

// Mergea la rama del worktree en la rama del checkout desde el que se creó
export function mergeWorktree(worktree: Worktree): string {
  if (!existsSync(worktree.root))
    throw new Error(
      `Ya no existe ${worktree.root}, donde se creó. Mergea ${worktree.branch} a mano`,
    )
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
    const source = join(main, file)
    const dest = join(path, file)
    // Sigue los enlaces. Uno roto no se copia
    const info = await stat(source).catch(() => null)
    if (!info) continue
    const isLink = (await lstat(source)).isSymbolicLink()
    // Un repo anidado aparece como carpeta: no se copia
    if (info.isDirectory() && !isLink) continue
    await mkdir(dirname(dest), { recursive: true })
    // De un archivo se copia el contenido. Un enlace a carpeta se recrea,
    // con ruta absoluta si apunta fuera del repo
    if (!info.isDirectory()) await copyFile(source, dest)
    else {
      const target = await readlink(source)
      const full = resolve(dirname(source), target)
      await symlink(full.startsWith(`${main}/`) ? target : full, dest)
    }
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
    out: result.stdout.toString().trimEnd(),
    err: result.stderr.toString().trim(),
  }
}

// Si el cwd está dentro de un worktree de kyubi (`kyubi --worktree x`), lo devuelve
export function currentWorktree(cwd: string): Worktree | null {
  const path = projectRoot(cwd)
  const match = /^(.*)\/\.kyubi\/worktrees\/([^/]+)$/.exec(path)
  if (!match) return null
  const [, main, name] = match as unknown as [string, string, string]
  const branch = `worktree-${name}`
  const root = creatorOf(path, branch, main)
  const base = baseFrom(path, root, main)
  return { name, path, branch, base, root, main }
}

const rootKey = (branch: string) => `branch.${branch}.kyubiroot`

// El checkout desde el que se creó el worktree
function creatorOf(path: string, branch: string, main: string): string {
  return git(path, ['config', '--get', rootKey(branch)]).out || main
}

function baseFrom(path: string, root: string, main: string): string {
  return mergeBase(path, existsSync(root) ? root : main)
}

function mergeBase(path: string, root: string): string {
  return git(path, ['merge-base', 'HEAD', git(root, ['rev-parse', 'HEAD']).out])
    .out
}
