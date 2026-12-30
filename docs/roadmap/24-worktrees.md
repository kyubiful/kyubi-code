[← Paso 23](23-subagentes.md) · [Índice](../ROADMAP.md) · [Paso 24b →](24b-menu-modales.md)

# Paso 24 — Git worktrees

*Fase F — Extensibilidad*

**Objetivo**: tareas aisladas que no pisan tu working tree.

Un git worktree es una copia de trabajo extra del mismo repo, en su propia rama. kyubi los crea en `.kyubi/worktrees/<nombre>` con la rama `worktree-<nombre>` y añade esa carpeta a `.git/info/exclude` para que el repo principal no la vea.

- **`kyubi --worktree <nombre>`** (`-w`): todo el harness usa `process.cwd()`, así que basta con moverse al worktree antes de arrancar. `/worktree` muestra los cambios y `/worktree merge` los trae a tu rama.
- **Subagentes aislados**: `agent({ ..., isolation: 'worktree' })` crea un worktree para ese subagente. Con `isolation: worktree` en el frontmatter de su `.md`, ese subagente se aísla siempre. Al terminar, kyubi hace commit de sus cambios y le dice al agente principal cómo traerlos (`git merge worktree-agent-...`). Si no ha cambiado nada, borra el worktree.

- **En la conversación**: si pides "trabaja en un worktree", el modelo usa `enter_worktree({ name })` y desde la siguiente tool trabaja ahí; `exit_worktree` vuelve a tu carpeta. `/fork` sigue en el worktree, porque es la misma conversación. Al salir, los cambios se quedan commiteados en su rama (sin cambios, se borra). `/clear` y `/resume` también vuelven a tu carpeta.

**Por defecto no hay worktree**: el agente edita tus archivos directamente. Las descripciones de `enter_worktree` e `isolation` le dicen al modelo que solo los use si se lo pides; es una instrucción, no un bloqueo, y `enter_worktree` además pasa por permisos. **Nunca se mergea solo.**

**Sin anidar**: todos los worktrees cuelgan de `.kyubi/worktrees` del repo principal. Uno creado desde otro worktree parte de su último commit y se mergea en él; no ve sus cambios sin commitear.

**`.worktreeinclude`**: un worktree solo trae lo que está en git. Para copiar archivos ignorados a cada worktree nuevo, lístalos (sintaxis de `.gitignore`) en `.worktreeinclude`, en la raíz del repo. Solo se copia lo que además está en `.gitignore`, así nunca acaba en un commit. Por ejemplo:

```
.env
KYUBI.md
.kyubi/config.json
.kyubi/config.local.json
```

La copia se hace al crear el worktree. Lo que cambie dentro (p.ej. un "permitir siempre") no vuelve a tu repo y se pierde al borrarlo.

Reglas para no perder trabajo ni salirse del aislamiento:

- **Nunca se borra con cambios.** Si el commit falla (p.ej. un hook `pre-commit`), el worktree se conserva y se avisa. El borrado no usa `--force`, y la rama se borra con `-d`.
- **Los archivos ignorados también cuentan.** `git worktree remove` los borraría sin avisar, así que el worktree se conserva si tiene alguno que no sea una copia sin tocar del repo principal (p.ej. un `node_modules` propio).
- **El nombre se valida**: solo letras, números, `-` y `_`, para que no salga de `.kyubi/worktrees`.
- **Un subagente aislado no escribe en el repo principal** con `write` ni `edit`. `bash` sí puede: esto evita despistes, no es un sandbox.
- **Sus hooks se ejecutan en el worktree**; `KYUBI_PROJECT_DIR` sigue apuntando al proyecto.

> El bundle de referencia (`step24` en adelante) no incluye estas reglas, ni `enter_worktree`, `isolation` en el frontmatter o `.worktreeinclude`. A partir de aquí habrá 22 tests más de los que indica cada paso.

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
+  if (values.worktree !== undefined) {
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
@@ -17,6 +17,13 @@ import {
 } from './core/config.ts'
 import { buildSystemPrompt, formatEnv, gatherEnv } from './core/context.ts'
 import { Mutex } from './core/mutex.ts'
+import {
+  commitWorktree,
+  createWorktree,
+  currentWorktree,
+  removeWorktree,
+  type Worktree,
+} from './core/worktree.ts'
 import { matchesRule, parseRule } from './core/permissions.ts'
 import type { AgentEvent, AgentEventBody } from './core/events.ts'
 import { Permissions, type PermissionMode } from './core/permissions.ts'
@@ -46,6 +53,7 @@ import { echoTool } from './tools/echo.ts'
 import { builtinTools } from './tools/index.ts'
 import { questionTool } from './tools/question.ts'
 import { taskTools } from './tools/tasks.ts'
+import { worktreeTools } from './tools/worktree.ts'
 import { webTools } from './tools/web.ts'
 
 export type HarnessOptions = {
@@ -84,6 +92,8 @@ export class Harness {
   agent: Agent
   session: SessionStore
   private lastMessageId: string | null = null
+  // Worktree en el que se ha entrado durante la conversación
+  private worktree: Worktree | undefined
   // Un único diálogo a la vez, aunque pregunten varios subagentes en paralelo
   private dialogs = new Mutex()
   private titlePending: Promise<void> | null = null
@@ -190,6 +200,13 @@ export class Harness {
     this.tasks.tasks = this.session.tasks()
     this.agent = this.createAgent(this.session.messages())
 
+    for (const tool of worktreeTools(
+      (name) => this.enterWorktree(name),
+      () => this.exitWorktree(),
+    )) {
+      this.tools.register(tool)
+    }
+
     const agents = opts.agents ?? builtinAgents
     if (agents.length) {
       this.tools.register(
@@ -200,6 +217,43 @@ export class Harness {
     }
   }
 
+  // Carpeta en la que trabaja ahora el agente principal
+  get workdir(): string {
+    return this.worktree?.path ?? this.cwd
+  }
+
+  private hooksFor(cwd: string): HookRunner {
+    return cwd === this.cwd ? this.hooks : this.hooks.at(cwd)
+  }
+
+  private async enterWorktree(name: string): Promise<string> {
+    if (this.worktree || currentWorktree(this.cwd)) {
+      throw new Error('Ya estás en un worktree')
+    }
+    this.worktree = await createWorktree(this.cwd, name)
+    const { path, branch, main } = this.worktree
+    this.agent.moveTo(path, main, this.hooksFor(path))
+    return `Ahora trabajas en ${path} (rama ${branch}). Usa rutas relativas o de esta carpeta.`
+  }
+
+  private exitWorktree(): string {
+    const worktree = this.worktree
+    if (!worktree) throw new Error('No has entrado en ningún worktree')
+    // Si el commit falla, lanza y seguimos dentro: no se pierde nada
+    const { changed, stat } = commitWorktree(
+      worktree,
+      `kyubi: cambios de ${worktree.name}`,
+    )
+    this.worktree = undefined
+    this.agent.moveTo(this.cwd, undefined, this.hooks)
+    if (!changed) {
+      return removeWorktree(worktree)
+        ? `De vuelta en ${this.cwd}. El worktree no tenía cambios y se ha borrado.`
+        : `De vuelta en ${this.cwd}. Sin cambios que commitear, pero ${worktree.path} tiene archivos ignorados: se conserva.`
+    }
+    return `De vuelta en ${this.cwd}. Los cambios siguen en la rama ${worktree.branch}:\n${stat}\nPara traerlos: git merge ${worktree.branch}`
+  }
+
   // Ejecuta un subagente: contexto limpio, sus propias tools y su propia sesión.
   // Sus eventos se reenvían al agente padre (con parentAgentId) para que la UI los vea.
   private async runSubagent(
@@ -211,9 +265,17 @@ export class Harness {
     const allowed = definition.tools?.map(parseRule)
     const tools = this.tools.filter(
       (tool) =>
-        tool.name !== 'agent' &&
+        !['agent', 'enter_worktree', 'exit_worktree'].includes(tool.name) &&
         (!allowed || allowed.some((rule) => matchesRule(rule, tool.name))),
     )
+    // Con isolation: 'worktree' (en la llamada o en la definición), el subagente
+    // trabaja en su propia copia. Si no, donde esté el agente que lo llama
+    const worktree =
+      (input.isolation ?? definition.isolation) === 'worktree'
+        ? await createWorktree(ctx.cwd, `agent-${newId().slice(0, 8)}`)
+        : undefined
+    const cwd = worktree?.path ?? ctx.cwd
+
     const session = SessionStore.create(this.cwd, {
       parentSessionId: this.session.id,
       agent: definition.name,
@@ -226,13 +288,16 @@ export class Harness {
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
       permissions: this.permissions,
-      hooks: this.hooks,
+      // En un worktree, los hooks actúan sobre él y las tools no pueden
+      // escribir en el repo principal
+      hooks: this.hooksFor(cwd),
+      protectedRoot: worktree?.main ?? ctx.protectedRoot,
       dialogs: this.dialogs,
     })
 
@@ -248,7 +313,23 @@ export class Harness {
     const last = agent.messages.findLast(
       (message) => message.role === 'assistant',
     )
-    const answer = last ? messageText(last).trim() : ''
+    let answer = last ? messageText(last).trim() : ''
+    if (worktree) {
+      try {
+        const { changed, stat } = commitWorktree(
+          worktree,
+          `kyubi: ${input.description}`,
+        )
+        if (changed) {
+          answer += `\n\nLos cambios están en la rama ${worktree.branch} (worktree ${worktree.path}):\n${stat}\nPara traerlos: git merge ${worktree.branch}`
+        } else if (!removeWorktree(worktree)) {
+          // Sin cambios se borra, salvo que tenga archivos ignorados propios
+          answer += `\n\nEl worktree se conserva en ${worktree.path}: tiene archivos ignorados.`
+        }
+      } catch (error) {
+        answer += `\n\nNo se pudo hacer commit, el worktree se conserva en ${worktree.path}.\n${errorMessage(error)}`
+      }
+    }
     if (ctx.signal.aborted) return `${answer}\n\n[subagente cancelado]`.trim()
     return `${answer || '(el subagente no devolvió texto)'}\n\n[subagente ${definition.name}: ${turns} turno/s, transcripción ${session.id.slice(0, 8)}]`
   }
@@ -259,10 +340,11 @@ export class Harness {
       model: this.model.id,
       tools: this.tools,
       system: this.system,
-      cwd: this.cwd,
+      cwd: this.workdir,
       sessionId: this.session.id,
       permissions: this.permissions,
-      hooks: this.hooks,
+      hooks: this.hooksFor(this.workdir),
+      protectedRoot: this.worktree?.main,
       dialogs: this.dialogs,
       reminder: () => this.tasks.reminder(),
       maybeCompact: (messages, lastUsage, signal) =>
@@ -308,6 +390,7 @@ export class Harness {
 
   // Cambia a otra sesión (nueva o retomada)
   loadSession(session: SessionStore): void {
+    this.worktree = undefined
     this.session = session
     this.tasks.tasks = session.tasks()
     this.usage.reset()
@@ -317,7 +400,14 @@ export class Harness {
   // Copia la conversación a una sesión nueva y sigue en ella
   fork(): void {
     const title = this.session.title
+    // Es la misma conversación: sigue en el worktree en el que estaba
+    const worktree = this.worktree
     this.loadSession(this.session.fork())
+    if (worktree) {
+      this.worktree = worktree
+      const { path, main } = worktree
+      this.agent.moveTo?.(path, main, this.hooksFor(path))
+    }
     if (title) this.rename(`${title} (fork)`)
   }
 
````

### `src/agents/index.ts` (cambios)

````diff
@@ -8,6 +8,7 @@
 //   description: Revisa cambios buscando bugs. Úsalo después de cambios grandes.
 //   tools: [read, grep, glob, bash]
 //   model: gpt-5.1-codex-mini
+//   isolation: worktree
 //   ---
 //   Eres un revisor de código...
 import { join } from 'node:path'
@@ -50,12 +51,16 @@ export async function loadAgents(cwd: string): Promise<AgentDefinition[]> {
     for (const file of await readMarkdownDir(dir)) {
       const { data, body } = file.frontmatter
       const name = String(data.name ?? file.name)
+      // Un valor mal escrito no puede dejar al agente sin aislar en silencio
+      if (data.isolation && data.isolation !== 'worktree')
+        throw new Error(`Agente ${name}: isolation solo admite "worktree"`)
       agents.set(name, {
         name,
         description: String(data.description ?? ''),
         tools: parseTools(data.tools),
         model: data.model ? String(data.model) : undefined,
         systemPrompt: body.trim(),
+        isolation: data.isolation === 'worktree' ? 'worktree' : undefined,
         source,
       })
     }
@@ -98,6 +103,12 @@ ${list}`,
       prompt: z
         .string()
         .describe('La tarea completa, con todo el contexto necesario'),
+      isolation: z
+        .enum(['worktree'])
+        .optional()
+        .describe(
+          'worktree: trabaja en una copia aislada del repo. Úsalo SOLO si el usuario pide worktrees',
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
  isolation?: 'worktree' // siempre en su propio worktree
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
+  worktreeStatus,
+} from '../core/worktree.ts'
 import type { PermissionMode } from '../core/permissions.ts'
 import { messageText } from '../core/types.ts'
 import { providerIds } from '../providers/index.ts'
@@ -322,6 +327,41 @@ export function builtinCommands(): Command[] {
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
+        const worktree = currentWorktree(harness.workdir)
+        if (!worktree) {
+          print(
+            'No estás en un worktree. Arranca con: kyubi --worktree <nombre>',
+          )
+          return handled
+        }
+        if (args && args !== 'merge') {
+          print('Uso: /worktree [merge]')
+          return handled
+        }
+        if (args === 'merge') {
+          const { changed } = commitWorktree(
+            worktree,
+            `kyubi: cambios de ${worktree.name}`,
+          )
+          if (!changed) print('No hay cambios que mergear')
+          else
+            print(`Mergeado en ${worktree.root}:\n${mergeWorktree(worktree)}`)
+          return handled
+        }
+        print(
+          `Worktree ${worktree.path}\nRama ${worktree.branch}\n${worktreeStatus(worktree)}\n\n` +
+            `/worktree merge para hacer commit y traer los cambios; para borrarlo, al salir: git worktree remove ${worktree.path}`,
+        )
+        return handled
+      },
+    },
     {
       name: 'tasks',
       description: 'Muestra la lista de tareas',
````

### `src/core/agent.ts` (cambios)

````diff
@@ -32,6 +32,7 @@ export type AgentOptions = {
   // (p.ej. el recordatorio de tareas abiertas)
   reminder?: () => string | undefined
   hooks?: HookRunner // paso 20
+  protectedRoot?: string // repo principal: no se escribe en él desde un worktree
   dialogs?: Mutex // los subagentes comparten el del agente principal (paso 23)
   // Antes de cada llamada al modelo: si devuelve algo, el historial se sustituye por
   // la versión compactada (paso 19). Lo decide el harness, que conoce la config.
@@ -100,6 +101,12 @@ export class Agent implements AgentRunner {
     return channel
   }
 
+  // Cambia la carpeta de trabajo en mitad de la conversación (worktrees).
+  // Vale desde la siguiente tool
+  moveTo(cwd: string, protectedRoot?: string, hooks?: HookRunner): void {
+    Object.assign(this.opts, { cwd, protectedRoot, hooks })
+  }
+
   // Añade un mensaje del usuario que se entregará al modelo al final del turno actual
   enqueue(text: string): void {
     this.queued.push(text)
@@ -400,6 +407,7 @@ export class Agent implements AgentRunner {
     const interactive = this.opts.permissions?.interactive ?? true
     return {
       cwd: this.opts.cwd,
+      protectedRoot: this.opts.protectedRoot,
       signal,
       agentId: this.id,
       emit,
````

### `src/core/tools.ts` (cambios)

````diff
@@ -6,6 +6,7 @@ import type { Question, QuestionAnswer } from './questions.ts'
 
 export interface ToolContext {
   cwd: string
+  protectedRoot?: string // fuera de `cwd` no se puede escribir dentro de esta carpeta
   signal: AbortSignal
   agentId: string
   // write/edit avisan de cada cambio (los checkpoints del paso 18 lo usan)
````

### `src/tools/fs.ts` (cambios)

````diff
@@ -1,6 +1,15 @@
 // Utilidades compartidas por las tools de archivos.
+import { realpathSync } from 'node:fs'
 import { mkdir } from 'node:fs/promises'
-import { dirname, isAbsolute, relative, resolve } from 'node:path'
+import {
+  basename,
+  dirname,
+  isAbsolute,
+  join,
+  relative,
+  resolve,
+  sep,
+} from 'node:path'
 import type { FileChange, ToolContext } from '../core/tools.ts'
 
 export function resolvePath(path: string, ctx: ToolContext): string {
@@ -18,12 +27,42 @@ export async function readText(path: string): Promise<string | null> {
   return (await file.exists()) ? await file.text() : null
 }
 
+// Ruta real aunque el archivo aún no exista (resuelve enlaces simbólicos)
+function realPath(path: string): string {
+  try {
+    return realpathSync(path)
+  } catch {
+    const parent = dirname(path)
+    return parent === path ? path : join(realPath(parent), basename(path))
+  }
+}
+
+function isInside(dir: string, path: string): boolean {
+  const rel = relative(dir, path)
+  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
+}
+
+// Un subagente aislado no puede tocar el repo principal
+function assertWritable(path: string, ctx: ToolContext) {
+  if (!ctx.protectedRoot) return
+  const target = realPath(resolve(path))
+  if (
+    isInside(realPath(ctx.protectedRoot), target) &&
+    !isInside(realPath(ctx.cwd), target)
+  ) {
+    throw new Error(
+      `${path} está en el repo principal. Trabaja dentro de tu worktree: ${ctx.cwd}`,
+    )
+  }
+}
+
 // Todos los cambios a archivos pasan por aquí: así se pueden registrar y deshacer
 export async function applyFileChange(
   path: string,
   newContent: string,
   ctx: ToolContext,
 ): Promise<FileChange> {
+  assertWritable(path, ctx)
   const before = await readText(path)
   await mkdir(dirname(path), { recursive: true })
   await Bun.write(path, newContent)
````

### `src/hooks/runner.ts` (cambios)

````diff
@@ -12,8 +12,15 @@ export class HookRunner {
     private hooks: HooksConfig,
     private cwd: string,
     private sessionId: () => string,
+    private projectDir = cwd,
   ) {}
 
+  // Los mismos hooks ejecutados en otra carpeta (el worktree de un subagente).
+  // KYUBI_PROJECT_DIR sigue apuntando al proyecto, donde están los scripts
+  at(cwd: string): HookRunner {
+    return new HookRunner(this.hooks, cwd, this.sessionId, this.projectDir)
+  }
+
   has(event: HookEventName): boolean {
     return Boolean(this.hooks[event]?.length)
   }
@@ -62,7 +69,7 @@ export class HookRunner {
       stdin: new Blob([payload]),
       stdout: 'pipe',
       stderr: 'pipe',
-      env: { ...process.env, KYUBI_PROJECT_DIR: this.cwd },
+      env: { ...process.env, KYUBI_PROJECT_DIR: this.projectDir },
     })
     const timer = setTimeout(() => proc.kill(), hook.timeoutMs)
     try {
````

### `src/core/worktree.ts` (nuevo)

````ts
// Git worktrees: una copia de trabajo extra del mismo repo, en su propia rama.
// El agente trabaja ahí sin pisar tu working tree; luego decides si mergear o borrar.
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
import { projectRoot } from './paths.ts'

export type Worktree = {
  name: string
  path: string
  branch: string
  base: string // commit del que partió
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
    throw new Error('Los worktrees necesitan un repositorio git')
  }
  const main = mainRoot(root)
  const path = join(main, '.kyubi', 'worktrees', name)
  const branch = `worktree-${name}`
  await ignoreWorktrees(root)

  if (await Bun.file(join(path, '.git')).exists()) {
    // Ya existía (p.ej. `kyubi --worktree x` por segunda vez): se reutiliza
    // La base es el ancestro común: así sus commits sin mergear cuentan como cambios
    return { name, path, branch, base: mergeBase(path, root), root, main }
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
// Si git falla (p.ej. un hook pre-commit) lanza un error: nunca se da por "sin cambios",
// porque entonces se borraría el worktree con el trabajo dentro
export function commitWorktree(
  worktree: Worktree,
  message: string,
): { changed: boolean; stat: string } {
  const run = (args: string[]) => {
    const result = git(worktree.path, args)
    if (result.code !== 0) {
      throw new Error(
        `git falló en ${worktree.path}; los cambios siguen ahí:\n${result.err || result.out}`,
      )
    }
    return result.out
  }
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
    throw new Error(`git merge falló:\n${result.out}\n${result.err}`)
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
````

### `src/tools/worktree.ts` (nuevo)

````ts
// Entrar y salir de un worktree en mitad de la conversación
import { z } from 'zod'
import { defineTool } from '../core/tools.ts'

export function worktreeTools(
  enter: (name: string) => Promise<string>,
  exit: () => string,
) {
  return [
    defineTool({
      name: 'enter_worktree',
      description: `Crea (o reutiliza) un git worktree y pasa a trabajar en él.
Úsala SOLO si el usuario pide trabajar en un worktree. Por defecto se editan sus archivos directamente.`,
      schema: z.object({
        name: z.string().describe('Nombre corto: letras, números, - y _'),
      }),
      readOnly: false,
      permissionTarget: (input) => input.name,
      execute: async (input) => await enter(input.name),
    }),
    defineTool({
      name: 'exit_worktree',
      description:
        'Vuelve del worktree a la carpeta original. No mergea nada. Úsala solo si el usuario lo pide.',
      schema: z.object({}),
      readOnly: false,
      execute: async () => exit(),
    }),
  ]
}
````

### `src/core/worktree.test.ts` (nuevo)

````ts
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { chmod, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Harness } from '../harness.ts'
import { HookRunner } from '../hooks/runner.ts'
import { MockProvider, type MockTurn } from '../providers/mock.ts'
import { applyFileChange, resolvePath } from '../tools/fs.ts'
import type { StreamRequest } from './provider.ts'
import { ConfigSchema } from './config.ts'
import {
  commitWorktree,
  createWorktree,
  currentWorktree,
  mergeWorktree,
  removeWorktree,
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
````

### `src/core/worktree.safety.test.ts` (nuevo)

````ts
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadAgents } from '../agents/index.ts'
import { Harness } from '../harness.ts'
import { MockProvider, type MockTurn } from '../providers/mock.ts'
import { ConfigSchema } from './config.ts'
import {
  commitWorktree,
  createWorktree,
  currentWorktree,
  removeWorktree,
} from './worktree.ts'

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
bun test     # 136 tests: aislamiento de subagentes en worktrees, sin perder cambios
bun src/cli.ts -w experimento
```

---

[← Paso 23](23-subagentes.md) · [Índice](../ROADMAP.md) · [Paso 24b →](24b-menu-modales.md)
