[← Paso 23](23-subagentes.md) · [Índice](../ROADMAP.md) · [Paso 25 →](25-claude-sdk.md)

# Paso 24 — Git worktrees

*Fase F — Extensibilidad*

**Objetivo**: tareas aisladas que no pisan tu working tree.

Un git worktree es una copia de trabajo extra del mismo repo, en su propia rama. kyubi los crea en `.kyubi/worktrees/<nombre>` con la rama `kyubi/<nombre>` y añade esa carpeta a `.git/info/exclude` para que el repo principal no la vea.

- **`kyubi --worktree <nombre>`** (`-w`): todo el harness usa `process.cwd()`, así que basta con moverse al worktree antes de arrancar. `/worktree` muestra los cambios y `/worktree merge` los trae a tu rama.
- **Subagentes aislados**: `agent({ ..., isolation: 'worktree' })` crea un worktree para ese subagente. Al terminar, kyubi hace commit de sus cambios y le dice al agente principal cómo traerlos (`git merge kyubi/agent-...`). Si no ha cambiado nada, borra el worktree.

## Instala

No hay dependencias nuevas en este paso.

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `src/cli.ts` (cambios)

````diff
@@ -12,6 +12,7 @@ const { values, positionals } = parseArgs({
     mode: { type: 'string' },
     continue: { type: 'boolean', short: 'c' },
     resume: { type: 'string', short: 'r' },
+    worktree: { type: 'string', short: 'w' },
     'no-interactive': { type: 'boolean' },
     help: { type: 'boolean', short: 'h' },
   },
@@ -30,6 +31,7 @@ if (values.help) {
       --mode <modo>       Modo de permisos: default, acceptEdits o plan
   -c, --continue          Retoma la última sesión de este proyecto
   -r, --resume <id>       Retoma una sesión concreta (vale el comienzo del id)
+  -w, --worktree <nombre> Trabaja en un git worktree aislado (.kyubi/worktrees/<nombre>)
       --no-interactive    No preguntar permisos (lo que haya que preguntar se deniega)
   -h, --help              Muestra esta ayuda`)
   process.exit(0)
@@ -38,6 +40,13 @@ if (values.help) {
 const resume = values.resume ?? (values.continue ? 'latest' : undefined)
 
 try {
+  if (values.worktree) {
+    // Todo lo demás usa process.cwd(): basta con movernos al worktree
+    const { createWorktree } = await import('./core/worktree.ts')
+    const worktree = await createWorktree(process.cwd(), values.worktree)
+    process.chdir(worktree.path)
+    console.error(`Worktree: ${worktree.path} (rama ${worktree.branch})`)
+  }
   const [command, arg] = positionals
   if (command === 'login') {
     if (!arg) throw new Error('Uso: kyubi login <provider>')
````

### `src/harness.ts` (cambios)

````diff
@@ -17,6 +17,11 @@ import {
 } from './core/config.ts'
 import { buildSystemPrompt, formatEnv, gatherEnv } from './core/context.ts'
 import { Mutex } from './core/mutex.ts'
+import {
+  commitWorktree,
+  createWorktree,
+  removeWorktree,
+} from './core/worktree.ts'
 import { matchesRule, parseRule } from './core/permissions.ts'
 import type { AgentEvent, AgentEventBody } from './core/events.ts'
 import { Permissions, type PermissionMode } from './core/permissions.ts'
@@ -214,6 +219,13 @@ export class Harness {
         tool.name !== 'agent' &&
         (!allowed || allowed.some((rule) => matchesRule(rule, tool.name))),
     )
+    // Con isolation: 'worktree', el subagente trabaja en su propia copia del repo
+    const worktree =
+      input.isolation === 'worktree'
+        ? await createWorktree(this.cwd, `agent-${newId().slice(0, 8)}`)
+        : undefined
+    const cwd = worktree?.path ?? this.cwd
+
     const session = SessionStore.create(this.cwd, {
       parentSessionId: this.session.id,
       agent: definition.name,
@@ -226,8 +238,8 @@ export class Harness {
         ? findModel(this.provider, definition.model).id
         : this.model.id,
       tools,
-      system: `${definition.systemPrompt}\n\n${formatEnv(gatherEnv(this.cwd))}`,
-      cwd: this.cwd,
+      system: `${definition.systemPrompt}\n\n${formatEnv(gatherEnv(cwd))}`,
+      cwd,
       agentId: `${definition.name}-${newId().slice(0, 6)}`,
       parentAgentId: ctx.agentId,
       sessionId: session.id,
@@ -248,7 +260,18 @@ export class Harness {
     const last = agent.messages.findLast(
       (message) => message.role === 'assistant',
     )
-    const answer = last ? messageText(last).trim() : ''
+    let answer = last ? messageText(last).trim() : ''
+    if (worktree) {
+      const { changed, stat } = commitWorktree(
+        worktree,
+        `kyubi: ${input.description}`,
+      )
+      if (changed) {
+        answer += `\n\nLos cambios están en la rama ${worktree.branch} (worktree ${worktree.path}):\n${stat}\nPara traerlos: git merge ${worktree.branch}`
+      } else {
+        removeWorktree(worktree) // sin cambios: no hace falta conservarlo
+      }
+    }
     if (ctx.signal.aborted) return `${answer}\n\n[subagente cancelado]`.trim()
     return `${answer || '(el subagente no devolvió texto)'}\n\n[subagente ${definition.name}: ${turns} turno/s, transcripción ${session.id.slice(0, 8)}]`
   }
````

### `src/agents/index.ts` (cambios)

````diff
@@ -98,6 +98,12 @@ ${list}`,
       prompt: z
         .string()
         .describe('La tarea completa, con todo el contexto necesario'),
+      isolation: z
+        .enum(['worktree'])
+        .optional()
+        .describe(
+          'worktree: trabaja en una copia aislada del repo (para cambios que no deben pisar otros)',
+        ),
     }),
     // El subagente no toca nada por sí mismo: sus tools pasan por los permisos.
     // Marcarla como solo lectura permite lanzar varios en paralelo.
````

### `src/agents/types.ts` (archivo completo)

````ts
export type AgentDefinition = {
  name: string // "explore"
  description: string // el modelo principal decide con esto cuándo delegar
  tools?: string[] // undefined = todas menos `agent`; admite comodines ("mcp__github__*")
  model?: string // undefined = el mismo que el agente principal
  systemPrompt: string // el cuerpo del .md
  source: 'builtin' | 'user' | 'project'
}

export type AgentToolInput = {
  type: string // nombre de un AgentDefinition
  prompt: string // el subagente no ve la conversación: el prompt tiene que ser autosuficiente
  description: string // 3-5 palabras para la UI
  isolation?: 'worktree' // paso 24: trabajar en un git worktree aparte
}
````

### `src/commands/builtin.ts` (cambios)

````diff
@@ -1,5 +1,10 @@
 // Comandos que vienen con kyubi. Los pasos siguientes añaden más.
 import { configPaths } from '../core/config.ts'
+import {
+  commitWorktree,
+  currentWorktree,
+  mergeWorktree,
+} from '../core/worktree.ts'
 import type { PermissionMode } from '../core/permissions.ts'
 import { messageText } from '../core/types.ts'
 import { providerIds } from '../providers/index.ts'
@@ -322,6 +327,37 @@ export function builtinCommands(): Command[] {
         return handled
       },
     },
+    {
+      name: 'worktree',
+      description:
+        'Estado del worktree actual (o /worktree merge para traer los cambios)',
+      argsHint: '[merge]',
+      source: 'builtin',
+      async run({ args, harness, print }) {
+        const worktree = currentWorktree(harness.cwd)
+        if (!worktree) {
+          print(
+            'No estás en un worktree. Arranca con: kyubi --worktree <nombre>',
+          )
+          return handled
+        }
+        const { changed, stat } = commitWorktree(
+          worktree,
+          `kyubi: cambios de ${worktree.name}`,
+        )
+        if (args === 'merge') {
+          if (!changed) print('No hay cambios que mergear')
+          else
+            print(`Mergeado en ${worktree.root}:\n${mergeWorktree(worktree)}`)
+          return handled
+        }
+        print(
+          `Worktree ${worktree.path}\nRama ${worktree.branch}\n${changed ? stat : 'Sin cambios'}\n\n` +
+            `/worktree merge para traer los cambios; para borrarlo, al salir: git worktree remove ${worktree.path}`,
+        )
+        return handled
+      },
+    },
     {
       name: 'tasks',
       description: 'Muestra la lista de tareas',
````

### `src/core/worktree.ts` (nuevo)

````ts
// Git worktrees: una copia de trabajo extra del mismo repo, en su propia rama.
// El agente trabaja ahí sin pisar tu working tree; luego decides si mergear o borrar.
//
//   .kyubi/worktrees/<nombre>   rama kyubi/<nombre>
import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { projectRoot } from './paths.ts'

export type Worktree = {
  name: string
  path: string
  branch: string
  base: string // commit del que partió
  root: string // raíz del repo principal
}

export async function createWorktree(
  cwd: string,
  name: string,
): Promise<Worktree> {
  const root = projectRoot(cwd)
  if (git(root, ['rev-parse', '--is-inside-work-tree']).code !== 0) {
    throw new Error('Los worktrees necesitan un repositorio git')
  }
  const path = join(root, '.kyubi', 'worktrees', name)
  const branch = `kyubi/${name}`
  await ignoreWorktrees(root)

  if (await Bun.file(join(path, '.git')).exists()) {
    // Ya existía (p.ej. `kyubi --worktree x` por segunda vez): se reutiliza
    return {
      name,
      path,
      branch,
      base: git(path, ['rev-parse', 'HEAD']).out,
      root,
    }
  }
  const base = git(root, ['rev-parse', 'HEAD'])
  if (base.code !== 0)
    throw new Error('El repositorio necesita al menos un commit')
  const add = git(root, ['worktree', 'add', '-b', branch, path, 'HEAD'])
  if (add.code !== 0) throw new Error(`git worktree add falló: ${add.err}`)
  return { name, path, branch, base: base.out, root }
}

// Hace commit de lo que haya pendiente y dice si la rama tiene cambios respecto a la base
export function commitWorktree(
  worktree: Worktree,
  message: string,
): { changed: boolean; stat: string } {
  if (git(worktree.path, ['status', '--porcelain']).out) {
    git(worktree.path, ['add', '-A'])
    git(worktree.path, [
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
  const stat = git(worktree.path, [
    'diff',
    '--stat',
    `${worktree.base}..HEAD`,
  ]).out
  return { changed: stat.length > 0, stat }
}

export function removeWorktree(worktree: Worktree): void {
  git(worktree.root, ['worktree', 'remove', '--force', worktree.path])
  git(worktree.root, ['branch', '-D', worktree.branch])
}

// Mergea la rama del worktree en la rama actual del repo principal
export function mergeWorktree(worktree: Worktree): string {
  const result = git(worktree.root, ['merge', '--no-edit', worktree.branch])
  if (result.code !== 0)
    throw new Error(`git merge falló:\n${result.out}\n${result.err}`)
  return result.out
}

// Que git no vea .kyubi/worktrees como archivos nuevos del repo principal
async function ignoreWorktrees(root: string) {
  const exclude = join(
    git(root, ['rev-parse', '--absolute-git-dir']).out,
    'info',
    'exclude',
  )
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
  const base = git(path, [
    'merge-base',
    'HEAD',
    git(root, ['rev-parse', 'HEAD']).out,
  ]).out
  return { name, path, branch: `kyubi/${name}`, base, root }
}
````

### `src/core/worktree.test.ts` (nuevo)

````ts
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Harness } from '../harness.ts'
import { MockProvider, type MockTurn } from '../providers/mock.ts'
import type { StreamRequest } from './provider.ts'
import { ConfigSchema } from './config.ts'
import {
  commitWorktree,
  createWorktree,
  currentWorktree,
  mergeWorktree,
} from './worktree.ts'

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

  expect(currentWorktree(worktree.path)?.branch).toBe('kyubi/feature')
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
    'refs/heads/kyubi/',
  ).split('\n')
  expect(branches).toHaveLength(2)
  const contents = branches
    .map((branch) => git('show', `${branch}:app.txt`))
    .sort()
  expect(contents).toEqual(['A', 'B'])
  const results = h.agent.messages[2]!.content
  expect(results[0]).toMatchObject({
    content: expect.stringContaining('git merge kyubi/agent-'),
  })
})
````

### `src/ui/app.test.tsx` (cambios)

````diff
@@ -93,5 +93,6 @@ test('autocompleta comandos con tab', async () => {
   await waitFor(t, '/help — Lista los comandos')
   t.mockInput.pressTab()
   t.mockInput.pressEnter()
-  await waitFor(t, '/clear — Empieza una conversación nueva')
+  // La salida de /help es larga: se comprueba la última línea, que es la que queda a la vista
+  await waitFor(t, '/worktree [merge]')
 })
````

## Comprueba

```bash
bun test     # 114 tests: dos subagentes editan el mismo archivo en worktrees distintos sin conflicto
bun src/cli.ts -w experimento
```

---

[← Paso 23](23-subagentes.md) · [Índice](../ROADMAP.md) · [Paso 25 →](25-claude-sdk.md)
