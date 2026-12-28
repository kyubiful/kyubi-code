[← Paso 7](07-usage.md) · [Índice](../ROADMAP.md) · [Paso 9 →](09-config.md)

# Paso 8 — Tools de archivos y bash

*Fase C — Agente útil*

**Objetivo**: que el agente pueda trabajar en un repo de verdad.

| Tool | Qué hace |
|---|---|
| `read` | Lee con números de línea, por partes (`offset`/`limit`) y con límites de tamaño |
| `write` | Crea o sobrescribe un archivo entero, creando las carpetas que falten |
| `edit` | Reemplaza un fragmento exacto. **Falla si no es único** (salvo con `replace_all`) |
| `glob` | Busca archivos por patrón respetando `.gitignore` (usa `git ls-files` si es un repo) |
| `grep` | Busca contenido con `rg` si está instalado; si no, recorre los archivos a mano |
| `bash` | Ejecuta un comando con timeout, cancelación y stdout+stderr juntos |

`write` y `edit` pasan por `applyFileChange` (`tools/fs.ts`), que registra el contenido anterior de cada archivo con `ctx.recordFileChange`. Ahora no hace nada; en el paso 18 servirá para deshacer cambios.

Las tools validan sus errores con mensajes pensados para el modelo: "old_string aparece 2 veces... añade más contexto" le dice exactamente cómo corregirse.

## Instala

No hay dependencias nuevas en este paso.

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `src/harness.ts` (cambios)

````diff
@@ -9,6 +9,7 @@ import { newId } from './core/types.ts'
 import { UsageTracker } from './core/usage.ts'
 import { createProvider } from './providers/index.ts'
 import { echoTool } from './tools/echo.ts'
+import { builtinTools } from './tools/index.ts'
 
 export type HarnessOptions = {
   provider: string | Provider // un id, o una instancia (los tests pasan un MockProvider)
@@ -35,7 +36,12 @@ export class Harness {
       opts.model ?? this.provider.models()[0]!.id,
     )
     this.cwd = opts.cwd ?? process.cwd()
-    this.tools = new ToolRegistry([echoTool])
+    // echo solo hace falta para el guion por defecto del mock
+    this.tools = new ToolRegistry(
+      this.provider.id === 'mock'
+        ? [...builtinTools(), echoTool]
+        : builtinTools(),
+    )
     this.agent = new Agent({
       provider: this.provider,
       model: this.model.id,
````

### `src/core/tools.ts` (cambios)

````diff
@@ -6,6 +6,14 @@ export interface ToolContext {
   cwd: string
   signal: AbortSignal
   agentId: string
+  // write/edit avisan de cada cambio (los checkpoints del paso 18 lo usan)
+  recordFileChange?(change: FileChange): void
+}
+
+export type FileChange = {
+  path: string // absoluta
+  before: string | null // null = el archivo no existía
+  after: string | null // null = se ha borrado
 }
 
 export interface Tool<I> {
````

### `src/tools/bash.ts` (nuevo)

````ts
import { z } from 'zod'
import { defineTool, truncate } from '../core/tools.ts'

export const bashTool = defineTool({
  name: 'bash',
  description: `Ejecuta un comando en bash y devuelve su salida (stdout y stderr juntos).
- Cada llamada es un proceso nuevo en el directorio de trabajo: "cd" no persiste entre llamadas.
- No uses comandos interactivos (editores, prompts): no hay terminal.
- Para leer, buscar o editar archivos usa read, grep, glob y edit en vez de cat, grep o sed.`,
  schema: z.object({
    command: z.string().describe('Comando a ejecutar'),
    timeoutMs: z
      .number()
      .int()
      .min(1000)
      .max(600_000)
      .default(120_000)
      .describe('Tiempo máximo en milisegundos'),
  }),
  readOnly: false,
  permissionTarget: (input) => input.command,
  async execute({ command, timeoutMs }, ctx) {
    // `exec 2>&1` junta stderr con stdout para conservar el orden real de la salida
    const proc = Bun.spawn(['bash', '-c', `exec 2>&1\n${command}`], {
      cwd: ctx.cwd,
      stdout: 'pipe',
      stdin: 'ignore',
    })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      proc.kill()
    }, timeoutMs)
    const onAbort = () => proc.kill()
    ctx.signal.addEventListener('abort', onAbort, { once: true })
    try {
      const [output, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        proc.exited,
      ])
      let result = truncate(output.trimEnd())
      if (timedOut) result += `\n[cancelado: superó ${timeoutMs}ms]`
      else if (ctx.signal.aborted) result += '\n[cancelado por el usuario]'
      else if (exitCode !== 0) result += `\n[exit code ${exitCode}]`
      return result || '(sin salida)'
    } finally {
      clearTimeout(timer)
      ctx.signal.removeEventListener('abort', onAbort)
    }
  },
})
````

### `src/tools/edit.ts` (nuevo)

````ts
import { z } from 'zod'
import { defineTool } from '../core/tools.ts'
import { applyFileChange, displayPath, readText, resolvePath } from './fs.ts'

export const editTool = defineTool({
  name: 'edit',
  description: `Reemplaza un fragmento exacto de un archivo por otro.
- old_string debe coincidir exactamente (espacios e indentación incluidos) y ser único en el archivo.
  Si aparece varias veces, añade líneas de contexto alrededor o usa replace_all.
- Lee el archivo con read antes de editarlo.`,
  schema: z.object({
    path: z.string().describe('Ruta del archivo'),
    old_string: z.string().min(1).describe('Texto exacto a reemplazar'),
    new_string: z.string().describe('Texto nuevo'),
    replace_all: z
      .boolean()
      .default(false)
      .describe('Reemplazar todas las apariciones'),
  }),
  readOnly: false,
  permissionTarget: (input) => input.path,
  async execute({ path, old_string, new_string, replace_all }, ctx) {
    const abs = resolvePath(path, ctx)
    const text = await readText(abs)
    if (text === null)
      throw new Error(`No existe: ${path}. Para crearlo usa write.`)
    if (old_string === new_string)
      throw new Error('old_string y new_string son iguales')

    const count = text.split(old_string).length - 1
    if (count === 0) {
      throw new Error(
        `No se encontró old_string en ${path}. Vuelve a leer el archivo y copia el texto exacto.`,
      )
    }
    if (count > 1 && !replace_all) {
      throw new Error(
        `old_string aparece ${count} veces en ${path}. Añade más contexto o usa replace_all.`,
      )
    }
    const updated = replace_all
      ? text.replaceAll(old_string, () => new_string)
      : text.replace(old_string, () => new_string) // función: evita que "$&" se interprete
    await applyFileChange(abs, updated, ctx)
    return `Editado ${displayPath(abs, ctx.cwd)} (${replace_all ? count : 1} reemplazo/s)`
  },
})
````

### `src/tools/fs.ts` (nuevo)

````ts
// Utilidades compartidas por las tools de archivos.
import { mkdir } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import type { FileChange, ToolContext } from '../core/tools.ts'

export function resolvePath(path: string, ctx: ToolContext): string {
  return isAbsolute(path) ? path : resolve(ctx.cwd, path)
}

// Ruta relativa al cwd para mostrar y para los permisos
export function displayPath(path: string, cwd: string): string {
  const rel = relative(cwd, path)
  return rel.startsWith('..') ? path : rel || '.'
}

export async function readText(path: string): Promise<string | null> {
  const file = Bun.file(path)
  return (await file.exists()) ? await file.text() : null
}

// Todos los cambios a archivos pasan por aquí: así se pueden registrar y deshacer
export async function applyFileChange(
  path: string,
  newContent: string,
  ctx: ToolContext,
): Promise<FileChange> {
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
    { cwd: dir, stdout: 'pipe', stderr: 'ignore' },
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
````

### `src/tools/glob.ts` (nuevo)

````ts
import { z } from 'zod'
import { defineTool } from '../core/tools.ts'
import { listFiles, resolvePath } from './fs.ts'

const MAX_RESULTS = 500

export const globTool = defineTool({
  name: 'glob',
  description: `Busca archivos por patrón glob (por ejemplo "src/**/*.ts" o "**/package.json").
Respeta .gitignore. Devuelve rutas relativas al directorio de búsqueda.`,
  schema: z.object({
    pattern: z.string().describe('Patrón glob'),
    path: z
      .string()
      .optional()
      .describe('Directorio donde buscar (por defecto, el de trabajo)'),
  }),
  readOnly: true,
  permissionTarget: (input) => input.path ?? '.',
  async execute({ pattern, path }, ctx) {
    const dir = resolvePath(path ?? '.', ctx)
    const glob = new Bun.Glob(pattern)
    const matches = (await listFiles(dir)).filter((file) => glob.match(file))
    if (!matches.length) return 'No se encontraron archivos'
    const shown = matches.slice(0, MAX_RESULTS).join('\n')
    const extra = matches.length - MAX_RESULTS
    return extra > 0
      ? `${shown}\n\n[${extra} resultados más: afina el patrón]`
      : shown
  },
})
````

### `src/tools/grep.ts` (nuevo)

````ts
import { z } from 'zod'
import { defineTool } from '../core/tools.ts'
import { listFiles, resolvePath } from './fs.ts'

const MAX_LINES = 200

export const grepTool = defineTool({
  name: 'grep',
  description: `Busca una expresión regular en el contenido de los archivos.
Devuelve líneas con el formato "archivo:línea:contenido". Respeta .gitignore.`,
  schema: z.object({
    pattern: z.string().describe('Expresión regular'),
    path: z.string().optional().describe('Directorio o archivo donde buscar'),
    glob: z
      .string()
      .optional()
      .describe('Filtra archivos por glob, p.ej. "*.ts"'),
    ignoreCase: z.boolean().default(false),
  }),
  readOnly: true,
  permissionTarget: (input) => input.path ?? '.',
  async execute({ pattern, path, glob, ignoreCase }, ctx) {
    const target = resolvePath(path ?? '.', ctx)
    const lines = Bun.which('rg')
      ? await ripgrep(pattern, target, glob, ignoreCase, ctx.cwd)
      : await fallback(pattern, target, glob, ignoreCase)
    if (!lines.length) return 'Sin coincidencias'
    const extra = lines.length - MAX_LINES
    const shown = lines.slice(0, MAX_LINES).join('\n')
    return extra > 0
      ? `${shown}\n\n[${extra} coincidencias más: afina la búsqueda]`
      : shown
  },
})

async function ripgrep(
  pattern: string,
  target: string,
  glob: string | undefined,
  ignoreCase: boolean,
  cwd: string,
): Promise<string[]> {
  const args = [
    'rg',
    '--line-number',
    '--no-heading',
    '--color',
    'never',
    '--max-columns',
    '300',
  ]
  if (ignoreCase) args.push('-i')
  if (glob) args.push('--glob', glob)
  args.push('-e', pattern, target)
  const proc = Bun.spawn(args, { cwd, stdout: 'pipe', stderr: 'pipe' })
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (code === 2) throw new Error(err.trim()) // 1 = sin coincidencias, 2 = error
  return out.split('\n').filter(Boolean)
}

// Sin ripgrep: recorre los archivos a mano
async function fallback(
  pattern: string,
  target: string,
  glob: string | undefined,
  ignoreCase: boolean,
): Promise<string[]> {
  const regex = new RegExp(pattern, ignoreCase ? 'i' : '')
  const filter = glob ? new Bun.Glob(glob) : null
  const results: string[] = []
  for (const file of await listFiles(target)) {
    if (filter && !filter.match(file.split('/').at(-1)!) && !filter.match(file))
      continue
    const text = await Bun.file(`${target}/${file}`)
      .text()
      .catch(() => '')
    if (text.includes('\0')) continue
    text.split('\n').forEach((line, i) => {
      if (regex.test(line))
        results.push(`${file}:${i + 1}:${line.slice(0, 300)}`)
    })
    if (results.length > MAX_LINES * 2) break
  }
  return results
}
````

### `src/tools/index.ts` (nuevo)

````ts
// Las tools que tiene el agente por defecto
import type { AnyTool } from '../core/tools.ts'
import { bashTool } from './bash.ts'
import { editTool } from './edit.ts'
import { globTool } from './glob.ts'
import { grepTool } from './grep.ts'
import { readTool } from './read.ts'
import { writeTool } from './write.ts'

export function builtinTools(): AnyTool[] {
  return [readTool, writeTool, editTool, globTool, grepTool, bashTool]
}
````

### `src/tools/read.ts` (nuevo)

````ts
import { stat } from 'node:fs/promises'
import { z } from 'zod'
import { defineTool } from '../core/tools.ts'
import { displayPath, resolvePath } from './fs.ts'

const MAX_BYTES = 2_000_000

export const readTool = defineTool({
  name: 'read',
  description: `Lee un archivo de texto y lo devuelve con números de línea (formato "N\\tlínea").
- Para archivos grandes usa offset y limit para leer por partes.
- Lee siempre un archivo antes de editarlo.
- Para buscar archivos usa glob; para buscar contenido, grep.`,
  schema: z.object({
    path: z
      .string()
      .describe(
        'Ruta del archivo (relativa al directorio de trabajo o absoluta)',
      ),
    offset: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('Primera línea a leer (empieza en 1)'),
    limit: z
      .number()
      .int()
      .min(1)
      .default(2000)
      .describe('Número máximo de líneas'),
  }),
  readOnly: true,
  permissionTarget: (input) => input.path,
  async execute({ path, offset = 1, limit }, ctx) {
    const abs = resolvePath(path, ctx)
    const info = await stat(abs).catch(() => null)
    if (!info) throw new Error(`No existe: ${path}`)
    if (info.isDirectory())
      throw new Error(`${path} es un directorio. Usa glob para listarlo.`)
    if (info.size > MAX_BYTES) {
      throw new Error(
        `${path} ocupa ${info.size} bytes. Usa offset/limit o grep.`,
      )
    }
    const text = await Bun.file(abs).text()
    if (text.includes('\0'))
      throw new Error(`${path} parece un archivo binario`)

    const lines = text.split('\n')
    const slice = lines.slice(offset - 1, offset - 1 + limit)
    const numbered = slice.map((line, i) => `${offset + i}\t${line}`).join('\n')
    const remaining = lines.length - (offset - 1 + slice.length)
    const footer =
      remaining > 0
        ? `\n\n[${remaining} líneas más. Usa offset=${offset + slice.length}]`
        : ''
    return `${displayPath(abs, ctx.cwd)}:\n${numbered}${footer}`
  },
})
````

### `src/tools/write.ts` (nuevo)

````ts
import { z } from 'zod'
import { defineTool } from '../core/tools.ts'
import { applyFileChange, displayPath, resolvePath } from './fs.ts'

export const writeTool = defineTool({
  name: 'write',
  description: `Crea un archivo o lo sobrescribe entero. Crea los directorios que falten.
- Para cambiar parte de un archivo existente usa edit, no write.`,
  schema: z.object({
    path: z.string().describe('Ruta del archivo'),
    content: z.string().describe('Contenido completo del archivo'),
  }),
  readOnly: false,
  permissionTarget: (input) => input.path,
  async execute({ path, content }, ctx) {
    const abs = resolvePath(path, ctx)
    const change = await applyFileChange(abs, content, ctx)
    const verb = change.before === null ? 'Creado' : 'Sobrescrito'
    return `${verb}: ${displayPath(abs, ctx.cwd)} (${content.split('\n').length} líneas)`
  },
})
````

### `src/tools/tools.test.ts` (nuevo)

````ts
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ToolRegistry,
  type FileChange,
  type ToolContext,
} from '../core/tools.ts'
import { builtinTools } from './index.ts'

let dir: string
let ctx: ToolContext
let changes: FileChange[]
const tools = new ToolRegistry(builtinTools())

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kyubi-tools-'))
  changes = []
  ctx = {
    cwd: dir,
    signal: new AbortController().signal,
    agentId: 'test',
    recordFileChange: (change) => changes.push(change),
  }
})
afterEach(() => rm(dir, { recursive: true, force: true }))

const run = (name: string, input: unknown) => tools.run(name, input, ctx)

test('write crea el archivo (y sus carpetas) y registra el cambio', async () => {
  const result = await run('write', { path: 'a/b.txt', content: 'hola\nmundo' })
  expect(result).toEqual({
    content: 'Creado: a/b.txt (2 líneas)',
    isError: false,
  })
  expect(await Bun.file(join(dir, 'a/b.txt')).text()).toBe('hola\nmundo')
  expect(changes).toEqual([
    { path: join(dir, 'a/b.txt'), before: null, after: 'hola\nmundo' },
  ])
})

test('read devuelve líneas numeradas y respeta offset/limit', async () => {
  await Bun.write(join(dir, 'f.txt'), 'uno\ndos\ntres\ncuatro')
  expect((await run('read', { path: 'f.txt' })).content).toBe(
    'f.txt:\n1\tuno\n2\tdos\n3\ttres\n4\tcuatro',
  )
  const part = await run('read', { path: 'f.txt', offset: 2, limit: 2 })
  expect(part.content).toBe(
    'f.txt:\n2\tdos\n3\ttres\n\n[1 líneas más. Usa offset=4]',
  )
  expect((await run('read', { path: 'nope.txt' })).isError).toBe(true)
})

test('edit reemplaza un fragmento único', async () => {
  await Bun.write(join(dir, 'f.ts'), 'const a = 1\nconst b = 2\n')
  const result = await run('edit', {
    path: 'f.ts',
    old_string: 'b = 2',
    new_string: 'b = 3',
  })
  expect(result.isError).toBe(false)
  expect(await Bun.file(join(dir, 'f.ts')).text()).toBe(
    'const a = 1\nconst b = 3\n',
  )
  expect(changes[0]!.before).toBe('const a = 1\nconst b = 2\n')
})

test('edit falla si old_string no es único, salvo con replace_all', async () => {
  await Bun.write(join(dir, 'f.ts'), 'x\nx\n')
  const fail = await run('edit', {
    path: 'f.ts',
    old_string: 'x',
    new_string: 'y',
  })
  expect(fail.isError).toBe(true)
  expect(fail.content).toContain('aparece 2 veces')
  const ok = await run('edit', {
    path: 'f.ts',
    old_string: 'x',
    new_string: '$&',
    replace_all: true,
  })
  expect(ok.isError).toBe(false)
  expect(await Bun.file(join(dir, 'f.ts')).text()).toBe('$&\n$&\n')
})

test('edit falla si no encuentra el texto', async () => {
  await Bun.write(join(dir, 'f.ts'), 'abc')
  const result = await run('edit', {
    path: 'f.ts',
    old_string: 'zzz',
    new_string: 'y',
  })
  expect(result.content).toContain('No se encontró')
})

test('glob busca por patrón y respeta .gitignore', async () => {
  Bun.spawnSync(['git', 'init', '-q'], { cwd: dir })
  await Bun.write(join(dir, '.gitignore'), 'ignorado/\n')
  await Bun.write(join(dir, 'src/a.ts'), '')
  await Bun.write(join(dir, 'src/b.js'), '')
  await Bun.write(join(dir, 'ignorado/c.ts'), '')
  expect((await run('glob', { pattern: '**/*.ts' })).content).toBe('src/a.ts')
})

test('grep encuentra coincidencias con su línea', async () => {
  await Bun.write(join(dir, 'a.ts'), 'uno\nfunction hola() {}\n')
  await Bun.write(join(dir, 'b.ts'), 'nada')
  const result = await run('grep', { pattern: 'function \\w+' })
  expect(result.content).toContain('a.ts:2:function hola() {}')
  expect(result.content).not.toContain('b.ts')
  expect((await run('grep', { pattern: 'zzz' })).content).toBe(
    'Sin coincidencias',
  )
})

test('bash ejecuta en el cwd, junta stderr e informa del exit code', async () => {
  const result = await run('bash', { command: 'pwd; echo error >&2; exit 3' })
  expect(result.content).toBe(`${dir}\nerror\n[exit code 3]`)
})

test('bash respeta el timeout', async () => {
  const result = await run('bash', { command: 'sleep 5', timeoutMs: 1000 })
  expect(result.content).toContain('superó 1000ms')
})

test('bash se cancela con el AbortSignal', async () => {
  const controller = new AbortController()
  const pending = tools.run(
    'bash',
    { command: 'sleep 5' },
    { ...ctx, signal: controller.signal },
  )
  setTimeout(() => controller.abort(), 100)
  expect((await pending).content).toContain('cancelado por el usuario')
})
````

## Comprueba

```bash
bun test                     # 38 tests: cada tool contra un directorio temporal
bun src/cli.ts -p "lee package.json y dime qué scripts tiene" --provider openai
```

## Para entender (y trampas)

- `bash` usa `exec 2>&1` para juntar stderr con stdout en el orden real en que se escriben.
- En `edit`, el reemplazo usa una función (`() => new_string`) en vez del string: si no, `"$&"` y similares se interpretarían como patrones de `String.replace`.
- La calidad de las `description` cambia mucho el comportamiento del modelo. Itera sobre ellas cuando lo uses de verdad.
- Ojo: desde este paso el agente real puede ejecutar comandos **sin preguntar**. Los permisos llegan en el paso 10; hasta entonces, pruébalo en un repo de juguete.

---

[← Paso 7](07-usage.md) · [Índice](../ROADMAP.md) · [Paso 9 →](09-config.md)
