// utilidades compartidas por las tools de archivos
import { realpathSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path'
import type { FileChange, ToolContext } from '../core/tools'

export function resolvePath(path: string, ctx: ToolContext): string {
  return isAbsolute(path) ? path : resolve(ctx.cwd, path)
}

// ruta relativa al cwd para mostrar y para los permisos
export function displayPath(path: string, cwd: string): string {
  const rel = relative(cwd, path)
  return rel.startsWith('..') ? path : rel || '.'
}

export async function readText(path: string): Promise<string | null> {
  const file = Bun.file(path)
  return (await file.exists()) ? await file.text() : null
}

// Ruta real aunque el archivo aún no exista (resuelve enlaces simbólicos)
function realPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    const parent = dirname(path)
    return parent == path ? path : join(realPath(parent), basename(path))
  }
}

function isInside(dir: string, path: string): boolean {
  const rel = relative(dir, path)
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

// Un subagente aislado no puede tocar el repo principal
function assertWritable(path: string, ctx: ToolContext) {
  if (!ctx.protectedRoot) return
  const target = realPath(resolve(path))
  if (
    isInside(realPath(ctx.protectedRoot), target) &&
    !isInside(realPath(ctx.cwd), target)
  ) {
    throw new Error(
      `${path} está en el repo principal. Trabaja dentro de tu worktree: ${ctx.cwd}`,
    )
  }
}

// Todos los cambios a archivos paran por aquí: así se pueden registrar y deshacer
export async function applyFileChange(
  path: string,
  newContent: string,
  ctx: ToolContext,
) {
  assertWritable(path, ctx)
  const before = await readText(path)
  await mkdir(dirname(path), { recursive: true })
  await Bun.write(path, newContent)
  const change: FileChange = { path, before, after: newContent }
  ctx.recordFileChange?.(change)
  return change
}

// Lista los archivos de un directorio respetando .gitignore cuando es un repo git
export async function listFiles(dir: string): Promise<string[]> {
  const git = Bun.spawnSync(
    ['git', 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { cwd: dir, stdout: 'pipe', stdin: 'ignore' },
  )
  if (git.exitCode === 0) {
    return git.stdout.toString().split('\0').filter(Boolean).sort()
  }
  const files: string[] = []
  for await (const file of new Bun.Glob('**/*').scan({ cwd: dir, dot: true })) {
    if (/(^|\/)(node_modules|\.git)\//.test(file)) continue
    files.push(file)
  }
  return files.sort()
}
