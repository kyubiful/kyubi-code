[← Paso 16](16-comandos.md) · [Índice](../ROADMAP.md) · [Paso 18 →](18-gestion-sesiones.md)

# Paso 17 — Sesiones: guardar y retomar

*Fase E — Sesiones*

**Objetivo**: cerrar kyubi y retomar la conversación.

Cada sesión es un archivo JSONL (una línea JSON por entrada) que **solo crece** (append-only): si kyubi se cierra a mitad de escritura, como mucho se pierde la última línea, y `SessionStore.open` la ignora.

```
~/.kyubi/projects/<proyecto>/<sessionId>.jsonl
```

- La primera línea es un `SessionHeader` con `version`, para poder migrar el formato en el futuro.
- Cada entrada tiene `id` y `parentId` (la entrada anterior): **el archivo es un árbol**. La rama activa se obtiene siguiendo `parentId` desde la última entrada. Ahora es una lista; en el paso 18 eso permitirá el rewind y el fork.
- El harness persiste escuchando eventos (`message_added`, `usage`, `tasks_updated`): el loop no sabe nada de archivos.
- El archivo no se crea hasta la primera entrada, así no quedan sesiones vacías.

`--continue` (`-c`) retoma la última sesión del proyecto y `--resume <id>` (`-r`) una concreta, admitiendo solo el comienzo del id como en git. `/clear` empieza una sesión nueva y `/resume` lista las recientes.

El evento `cleared` del paso 16 se sustituye por `session_loaded`, que lleva los mensajes: la TUI se redibuja con el historial (`itemsFromMessages`).

## Instala

No hay dependencias nuevas en este paso.

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `bunfig.toml` (archivo completo)

````toml
preload = ["@opentui/solid/preload"]

# Los tests de la TUI también necesitan el plugin de Solid
[test]
preload = ["@opentui/solid/preload", "./src/test-setup.ts"]

[fmt]
semi = false
singleQuote = true
````

### `src/cli.ts` (cambios)

````diff
@@ -10,6 +10,8 @@ const { values, positionals } = parseArgs({
     provider: { type: 'string' },
     model: { type: 'string', short: 'm' },
     mode: { type: 'string' },
+    continue: { type: 'boolean', short: 'c' },
+    resume: { type: 'string', short: 'r' },
     'no-interactive': { type: 'boolean' },
     help: { type: 'boolean', short: 'h' },
   },
@@ -25,11 +27,15 @@ if (values.help) {
       --provider <id>     Provider a usar (por defecto: el de la config, o openai)
   -m, --model <id>        Modelo a usar
       --mode <modo>       Modo de permisos: default, acceptEdits o plan
+  -c, --continue          Retoma la última sesión de este proyecto
+  -r, --resume <id>       Retoma una sesión concreta (vale el comienzo del id)
       --no-interactive    No preguntar permisos (lo que haya que preguntar se deniega)
   -h, --help              Muestra esta ayuda`)
   process.exit(0)
 }
 
+const resume = values.resume ?? (values.continue ? 'latest' : undefined)
+
 try {
   const [command, arg] = positionals
   if (command === 'login') {
@@ -54,6 +60,7 @@ try {
       model: values.model,
       mode: parseMode(values.mode),
       interactive: !values['no-interactive'],
+      resume,
     })
   } else {
     // La TUI usa JSX de Solid, que necesita un plugin de Bun. bunfig.toml lo carga con
@@ -61,7 +68,7 @@ try {
     // aquí y cargando la TUI con import() dinámico, `kyubi` funciona desde cualquier carpeta.
     await import('@opentui/solid/preload')
     const { startTui } = await import('./ui/app.tsx')
-    await startTui()
+    await startTui({ resume })
   }
 } catch (error) {
   console.error(`Error: ${error instanceof Error ? error.message : error}`)
````

### `src/harness.ts` (cambios)

````diff
@@ -19,9 +19,10 @@ import { Permissions, type PermissionMode } from './core/permissions.ts'
 import { findModel, type ModelInfo, type Provider } from './core/provider.ts'
 import { TaskStore } from './core/tasks.ts'
 import { errorMessage, ToolRegistry } from './core/tools.ts'
-import { newId, type Message } from './core/types.ts'
+import type { Message } from './core/types.ts'
 import { UsageTracker } from './core/usage.ts'
 import { createProvider } from './providers/index.ts'
+import { SessionStore } from './session/store.ts'
 import { echoTool } from './tools/echo.ts'
 import { builtinTools } from './tools/index.ts'
 import { questionTool } from './tools/question.ts'
@@ -35,6 +36,14 @@ export type HarnessOptions = {
   system?: string // system prompt (create() lo construye con buildSystemPrompt)
   interactive?: boolean // false: nadie puede responder a las preguntas de permisos
   commands?: Command[] // comandos .md del usuario y del proyecto
+  session?: SessionStore // sesión retomada; si no, se crea una nueva
+}
+
+export type CreateOptions = {
+  cwd: string
+  overrides?: ConfigInput // flags de la CLI
+  interactive?: boolean
+  resume?: string // id de sesión, o 'latest' para la más reciente (--continue)
 }
 
 export class Harness {
@@ -46,22 +55,32 @@ export class Harness {
   readonly commands: CommandRegistry
   readonly usage = new UsageTracker()
   readonly tasks = new TaskStore()
-  readonly sessionId = newId()
-  // Cambian con /model y /clear
+  // Cambian con /model, /clear y /resume
   provider: Provider
   model: ModelInfo
   agent: Agent
+  session: SessionStore
 
   // Carga la configuración y crea el harness (lo que usan la CLI y la TUI)
-  static async create(
-    cwd: string,
-    overrides: ConfigInput = {},
-    interactive = true,
-  ): Promise<Harness> {
-    const config = await loadConfig(cwd, overrides)
+  static async create(opts: CreateOptions): Promise<Harness> {
+    const { cwd } = opts
+    const config = await loadConfig(cwd, opts.overrides)
     const system = await buildSystemPrompt(cwd)
     const commands = await loadCustomCommands(cwd)
-    return new Harness({ config, cwd, interactive, system, commands })
+    let session: SessionStore | undefined
+    if (opts.resume === 'latest') {
+      session = (await SessionStore.latest(cwd)) ?? undefined
+    } else if (opts.resume) {
+      session = await SessionStore.find(cwd, opts.resume)
+    }
+    return new Harness({
+      config,
+      cwd,
+      interactive: opts.interactive,
+      system,
+      commands,
+      session,
+    })
   }
 
   constructor(opts: HarnessOptions) {
@@ -93,7 +112,9 @@ export class Harness {
       ...builtinCommands(),
       ...(opts.commands ?? []),
     ])
-    this.agent = this.createAgent([])
+    this.session = opts.session ?? SessionStore.create(this.cwd)
+    this.tasks.tasks = this.session.tasks()
+    this.agent = this.createAgent(this.session.messages())
   }
 
   private createAgent(messages: Message[]): Agent {
@@ -103,7 +124,7 @@ export class Harness {
       tools: this.tools,
       system: this.system,
       cwd: this.cwd,
-      sessionId: this.sessionId,
+      sessionId: this.session.id,
       permissions: this.permissions,
       reminder: () => this.tasks.reminder(),
       messages,
@@ -142,9 +163,15 @@ export class Harness {
 
   // Conversación nueva
   clear(): void {
-    this.agent = this.createAgent([])
+    this.loadSession(SessionStore.create(this.cwd))
+  }
+
+  // Cambia a otra sesión (nueva o retomada)
+  loadSession(session: SessionStore): void {
+    this.session = session
+    this.tasks.tasks = session.tasks()
     this.usage.reset()
-    this.tasks.tasks = []
+    this.agent = this.createAgent(session.messages())
   }
 
   // Lo que pasa cuando el usuario envía un mensaje (o un /comando)
@@ -156,11 +183,32 @@ export class Harness {
       text = prompt
     }
     for await (const event of this.agent.run(text, signal)) {
-      if (event.type === 'usage') this.usage.add(event.usage)
+      this.record(event)
       yield event
     }
   }
 
+  // Lo que hay que guardar de cada evento
+  private record(event: AgentEvent): void {
+    if (event.parentAgentId) return // los subagentes tienen su propia sesión (paso 23)
+    switch (event.type) {
+      case 'message_added':
+        this.session.append({ type: 'message', message: event.message })
+        break
+      case 'usage':
+        this.usage.add(event.usage)
+        this.session.append({
+          type: 'usage',
+          usage: event.usage,
+          model: this.model.id,
+        })
+        break
+      case 'tasks_updated':
+        this.session.append({ type: 'tasks', tasks: event.tasks })
+        break
+    }
+  }
+
   // Ejecuta un comando; su salida llega como eventos `notice`.
   // Devuelve el prompt a enviar al agente si el comando lo pide.
   private async *runCommand(
@@ -171,6 +219,7 @@ export class Harness {
     const emit = (body: AgentEventBody) =>
       channel.push({ ...body, agentId: 'main' })
     let prompt: string | undefined
+    const sessionBefore = this.session
 
     this.commands
       .get(name)!
@@ -180,7 +229,10 @@ export class Harness {
         print: (text, level = 'info') => emit({ type: 'notice', level, text }),
       })
       .then((result) => {
-        if (name === 'clear') emit({ type: 'cleared' })
+        // /clear, /resume...: si cambió la sesión, la UI tiene que redibujarse
+        if (this.session !== sessionBefore) {
+          emit({ type: 'session_loaded', messages: this.agent.messages })
+        }
         if (result.type === 'prompt') prompt = result.prompt
       })
       .catch((error) =>
````

### `src/headless.ts` (cambios)

````diff
@@ -13,18 +13,20 @@ export type HeadlessOptions = {
   model?: string
   mode?: PermissionMode
   interactive: boolean // false: las preguntas de permisos se deniegan solas
+  resume?: string // id de sesión o 'latest'
 }
 
 export async function runHeadless(opts: HeadlessOptions): Promise<void> {
-  const harness = await Harness.create(
-    process.cwd(),
-    {
+  const harness = await Harness.create({
+    cwd: process.cwd(),
+    overrides: {
       provider: opts.provider,
       model: opts.model,
       permissions: { mode: opts.mode },
     },
-    opts.interactive,
-  )
+    interactive: opts.interactive,
+    resume: opts.resume,
+  })
   const controller = new AbortController()
   process.once('SIGINT', () => controller.abort())
 
@@ -75,6 +77,8 @@ export async function runHeadless(opts: HeadlessOptions): Promise<void> {
     `tokens: in ${formatTokens(total.inputTokens)} (cached ${formatTokens(total.cachedTokens ?? 0)})` +
       ` / out ${formatTokens(total.outputTokens)} — ${context.percent}% de contexto`,
   )
+  await harness.session.flush()
+  console.error(`sesión: ${harness.session.id}`)
   if (!ok) process.exitCode = 1
 }
 
````

### `src/test-setup.ts` (nuevo)

````ts
// Se carga antes de los tests (ver bunfig.toml). Todos los tests usan un
// ~/.kyubi temporal, así nunca tocan tus sesiones ni tu configuración reales.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.KYUBI_HOME = mkdtempSync(join(tmpdir(), 'kyubi-home-'))
````

### `src/commands/builtin.ts` (cambios)

````diff
@@ -1,7 +1,9 @@
 // Comandos que vienen con kyubi. Los pasos siguientes añaden más.
 import { configPaths } from '../core/config.ts'
 import type { PermissionMode } from '../core/permissions.ts'
+import { messageText } from '../core/types.ts'
 import { providerIds } from '../providers/index.ts'
+import { listSessionFiles, SessionStore } from '../session/store.ts'
 import type { Command } from './types.ts'
 
 const handled = { type: 'handled' } as const
@@ -116,6 +118,35 @@ export function builtinCommands(): Command[] {
         return handled
       },
     },
+    {
+      name: 'resume',
+      description: 'Retoma una sesión anterior (sin id, lista las recientes)',
+      argsHint: '[id]',
+      source: 'builtin',
+      async run({ args, harness, print }) {
+        if (args) {
+          harness.loadSession(await SessionStore.find(harness.cwd, args))
+          print(`Sesión ${harness.session.id.slice(0, 8)} retomada`)
+          return handled
+        }
+        const files = (await listSessionFiles(harness.cwd)).slice(0, 10)
+        if (!files.length) {
+          print('No hay sesiones guardadas en este proyecto')
+          return handled
+        }
+        const lines = await Promise.all(
+          files.map(async (file) => {
+            const first = (await SessionStore.open(file.path)).messages()[0]
+            const preview = first ? messageText(first).slice(0, 60) : '(vacía)'
+            return `${file.id.slice(0, 8)}  ${file.mtime.toLocaleString()}  ${preview}`
+          }),
+        )
+        print(
+          `${lines.join('\n')}\n\nUsa /resume <id> (vale el comienzo del id)`,
+        )
+        return handled
+      },
+    },
     {
       name: 'tasks',
       description: 'Muestra la lista de tareas',
````

### `src/core/events.ts` (archivo completo)

````ts
// Todo lo que pasa dentro del agente sale como un evento. La UI, el modo headless,
// las sesiones y los tests solo escuchan eventos: ninguno conoce el loop por dentro.
import type { PermissionRequest } from './permissions.ts'
import type { StopReason } from './provider.ts'
import type { QuestionRequest } from './questions.ts'
import type { Task } from './tasks.ts'
import type { Message, Usage } from './types.ts'

export type AgentEventBody =
  | { type: 'turn_start'; turn: number }
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; text: string }
  | { type: 'tool_start'; toolUseId: string; name: string; input: unknown }
  | {
      type: 'tool_end'
      toolUseId: string
      name: string
      result: string
      isError: boolean
      durationMs: number
    }
  | { type: 'message_added'; message: Message } // las sesiones persisten escuchando esto
  | { type: 'usage'; usage: Usage }
  | { type: 'turn_end'; turn: number; stopReason: StopReason }
  | { type: 'error'; error: string; retryable: boolean }
  | { type: 'done'; reason: 'completed' | 'aborted' | 'max_turns' | 'error' }
  | { type: 'permission_request'; request: PermissionRequest } // la UI llama a request.respond()
  | { type: 'question_request'; request: QuestionRequest }
  | { type: 'tasks_updated'; tasks: Task[] }
  | { type: 'notice'; level: 'info' | 'error'; text: string } // salida de los /comandos
  | { type: 'session_loaded'; messages: Message[] } // /clear, /resume: la UI se redibuja

// parentAgentId lo usan los subagentes (paso 23)
type EventBase = { agentId: string; parentAgentId?: string }

export type AgentEvent = EventBase & AgentEventBody
````

### `src/session/store.ts` (nuevo)

````ts
// Sesiones en JSONL: una línea JSON por entrada, solo se añade al final (append-only).
// Si kyubi se cierra a mitad de escritura, como mucho se pierde la última línea.
//
//   ~/.kyubi/projects/<proyecto>/<sessionId>.jsonl
import { appendFile, mkdir, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { kyubiHome, projectRoot } from '../core/paths.ts'
import type { Task } from '../core/tasks.ts'
import { newId, type Message } from '../core/types.ts'
import type { SessionEntry, SessionEntryBody, SessionHeader } from './types.ts'

export class SessionStore {
  private entries: SessionEntry[] = []
  private byId = new Map<string, SessionEntry>()
  private writing: Promise<unknown> = Promise.resolve()
  private writeError: unknown = null
  private created: boolean

  private constructor(
    readonly path: string,
    readonly header: SessionHeader,
    entries: SessionEntry[],
    created: boolean,
  ) {
    for (const entry of entries) this.index(entry)
    this.created = created
  }

  get id(): string {
    return this.header.sessionId
  }

  // La última entrada es la hoja de la rama activa
  get leafId(): string | null {
    return this.entries.at(-1)?.id ?? null
  }

  // Sesión nueva. El archivo no se crea hasta la primera entrada (así no quedan
  // sesiones vacías cada vez que abres y cierras kyubi).
  static create(cwd: string, extra: Partial<SessionHeader> = {}): SessionStore {
    const sessionId = newId()
    const header: SessionHeader = {
      type: 'session',
      version: 1,
      sessionId,
      cwd,
      createdAt: new Date().toISOString(),
      ...extra,
    }
    return new SessionStore(
      join(sessionsDir(cwd), `${sessionId}.jsonl`),
      header,
      [],
      false,
    )
  }

  static async open(path: string): Promise<SessionStore> {
    const lines = (await Bun.file(path).text()).split('\n').filter(Boolean)
    const parsed: unknown[] = []
    for (const line of lines) {
      try {
        parsed.push(JSON.parse(line))
      } catch {
        // Línea rota (p.ej. kyubi se cerró mientras escribía): se ignora
      }
    }
    const [header, ...entries] = parsed as [SessionHeader, ...SessionEntry[]]
    if (header?.type !== 'session')
      throw new Error(`${path} no es una sesión de kyubi`)
    return new SessionStore(path, header, entries, true)
  }

  // Busca por id completo o por su comienzo (como los hashes de git)
  static async find(cwd: string, idOrPrefix: string): Promise<SessionStore> {
    const files = await listSessionFiles(cwd)
    const matches = files.filter((file) => file.id.startsWith(idOrPrefix))
    if (matches.length !== 1) {
      throw new Error(
        matches.length
          ? `Varias sesiones empiezan por ${idOrPrefix}`
          : `No existe la sesión ${idOrPrefix}`,
      )
    }
    return SessionStore.open(matches[0]!.path)
  }

  // La sesión más reciente del proyecto (--continue)
  static async latest(cwd: string): Promise<SessionStore | null> {
    const [newest] = await listSessionFiles(cwd)
    return newest ? SessionStore.open(newest.path) : null
  }

  append(body: SessionEntryBody): SessionEntry {
    const entry = {
      id: body.type === 'message' ? body.message.id : newId(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      ...body,
    } as SessionEntry
    this.index(entry)
    const line = `${JSON.stringify(entry)}\n`
    // Las escrituras se encadenan para que nunca se mezclen ni se desordenen
    this.writing = this.writing
      .then(async () => {
        if (!this.created) {
          await mkdir(join(this.path, '..'), { recursive: true })
          await appendFile(this.path, `${JSON.stringify(this.header)}\n`)
          this.created = true
        }
        await appendFile(this.path, line)
      })
      // Un fallo de disco no debe tumbar el agente: se guarda y flush() lo lanza
      .catch((error) => {
        this.writeError = error
      })
    return entry
  }

  // Espera a que se hayan escrito todas las entradas (antes de salir, en tests...)
  async flush(): Promise<void> {
    await this.writing
    if (this.writeError) throw this.writeError
  }

  // Entradas de la rama activa, de la raíz a la hoja
  branch(leafId: string | null = this.leafId): SessionEntry[] {
    const path: SessionEntry[] = []
    let current = leafId ? this.byId.get(leafId) : undefined
    while (current) {
      path.push(current)
      current = current.parentId ? this.byId.get(current.parentId) : undefined
    }
    return path.reverse()
  }

  // Los mensajes que hay que enviar al modelo
  messages(): Message[] {
    return this.branch().flatMap((entry) =>
      entry.type === 'message' ? [entry.message] : [],
    )
  }

  tasks(): Task[] {
    const last = this.branch().findLast((entry) => entry.type === 'tasks')
    return last?.type === 'tasks' ? last.tasks : []
  }

  all(): readonly SessionEntry[] {
    return this.entries
  }

  private index(entry: SessionEntry) {
    this.entries.push(entry)
    this.byId.set(entry.id, entry)
  }
}

export function sessionsDir(cwd: string): string {
  // "/home/yo/proyecto" → "-home-yo-proyecto"
  const encoded = projectRoot(cwd).replace(/[^a-zA-Z0-9]/g, '-')
  return join(kyubiHome(), 'projects', encoded)
}

// Archivos de sesión del proyecto, del más reciente al más antiguo
export async function listSessionFiles(
  cwd: string,
): Promise<{ id: string; path: string; mtime: Date }[]> {
  const dir = sessionsDir(cwd)
  const names = await readdir(dir).catch(() => [] as string[])
  const files = await Promise.all(
    names
      .filter((name) => name.endsWith('.jsonl'))
      .map(async (name) => {
        const path = join(dir, name)
        return {
          id: name.slice(0, -'.jsonl'.length),
          path,
          mtime: (await stat(path)).mtime,
        }
      }),
  )
  return files.sort((a, b) => b.mtime.getTime() - a.mtime.getTime())
}
````

### `src/session/types.ts` (nuevo)

````ts
import type { Task } from '../core/tasks.ts'
import type { FileChange } from '../core/tools.ts'
import type { Message, Usage } from '../core/types.ts'

// Primera línea del archivo. `version` permite migrar el formato en el futuro.
export type SessionHeader = {
  type: 'session'
  version: 1
  sessionId: string
  cwd: string
  createdAt: string
  parentSessionId?: string // fork o subagente
}

// Cada línea siguiente es una entrada. `parentId` apunta a la entrada anterior,
// así que el archivo forma un árbol: la rama activa se obtiene siguiendo
// parentId desde la última entrada (eso permite el rewind y el fork del paso 18).
type EntryBase = { id: string; parentId: string | null; timestamp: string }

export type SessionEntryBody =
  | { type: 'message'; message: Message } // id de la entrada = message.id
  | { type: 'usage'; usage: Usage; model: string }
  | { type: 'tasks'; tasks: Task[] }
  | { type: 'compaction'; summary: string; firstKeptId: string } // paso 19
  | { type: 'checkpoint'; messageId: string; changes: FileChange[] } // paso 18
  | { type: 'rewind' } // paso 18: su parentId es el punto al que se vuelve
  | {
      type: 'meta'
      key: 'title' | 'provider_session' | (string & {})
      value: unknown
    }

export type SessionEntry = EntryBase & SessionEntryBody
````

### `src/ui/app.tsx` (cambios)

````diff
@@ -12,7 +12,7 @@ import { Harness } from '../harness.ts'
 import { ChatItemView } from './components/chat-item.tsx'
 import { PermissionDialog } from './components/permission-dialog.tsx'
 import { QuestionDialog } from './components/question-dialog.tsx'
-import { notice, reduce, type ChatItem } from './store.ts'
+import { itemsFromMessages, notice, reduce, type ChatItem } from './store.ts'
 import { theme } from './theme.ts'
 
 type Dialog =
@@ -34,10 +34,15 @@ export function App(props: { harness: Harness; onExit: () => void }) {
     renderer.nativeScene,
   )
 
-  const [items, setItems] = createSignal<ChatItem[]>([])
+  // Si se retoma una sesión, la pantalla empieza con su historial
+  const [items, setItems] = createSignal<ChatItem[]>(
+    itemsFromMessages(harness.agent.messages),
+  )
   const [busy, setBusy] = createSignal(false)
   const [dialog, setDialog] = createSignal<Dialog | null>(null)
-  const [tasks, setTasks] = createSignal<Task[]>([])
+  const [tasks, setTasks] = createSignal<Task[]>(
+    structuredClone(harness.tasks.tasks),
+  )
   const [queued, setQueued] = createSignal<string[]>([])
   const [mode, setMode] = createSignal(harness.permissions.mode)
   const [expanded, setExpanded] = createSignal(false)
@@ -86,8 +91,8 @@ export function App(props: { harness: Harness; onExit: () => void }) {
           case 'tasks_updated':
             setTasks(event.tasks)
             break
-          case 'cleared':
-            setTasks([])
+          case 'session_loaded':
+            setTasks(structuredClone(harness.tasks.tasks))
             setUsage('')
             break
           case 'usage':
@@ -282,8 +287,11 @@ export function App(props: { harness: Harness; onExit: () => void }) {
   )
 }
 
-export async function startTui(): Promise<void> {
-  const harness = await Harness.create(process.cwd())
+export async function startTui(opts: { resume?: string } = {}): Promise<void> {
+  const harness = await Harness.create({
+    cwd: process.cwd(),
+    resume: opts.resume,
+  })
   let renderer: { destroy(): void } | undefined
   await render(
     () => {
@@ -291,8 +299,9 @@ export async function startTui(): Promise<void> {
       return (
         <App
           harness={harness}
-          onExit={() => {
+          onExit={async () => {
             renderer?.destroy()
+            await harness.session.flush() // que no se pierda lo último de la sesión
             process.exit(0)
           }}
         />
````

### `src/ui/store.ts` (cambios)

````diff
@@ -2,7 +2,7 @@
 // `reduce` es una función pura: (items, evento) → items nuevos. Así se puede
 // testear sin pintar nada, y la TUI solo tiene que dibujar `items`.
 import type { AgentEvent } from '../core/events.ts'
-import { newId } from '../core/types.ts'
+import { newId, type Message } from '../core/types.ts'
 
 export type ChatItem =
   | { kind: 'user'; id: string; text: string }
@@ -93,8 +93,8 @@ export function reduce(items: ChatItem[], event: AgentEvent): ChatItem[] {
       ]
     case 'notice':
       return [...items, notice(event.text, event.level)]
-    case 'cleared':
-      return []
+    case 'session_loaded':
+      return itemsFromMessages(event.messages)
     case 'done':
       if (event.reason === 'aborted') return [...items, notice('Cancelado')]
       if (event.reason === 'max_turns') {
@@ -111,6 +111,45 @@ export function reduce(items: ChatItem[], event: AgentEvent): ChatItem[] {
   }
 }
 
+// Reconstruye la pantalla a partir de un historial (al retomar una sesión)
+export function itemsFromMessages(messages: readonly Message[]): ChatItem[] {
+  const items: ChatItem[] = []
+  for (const message of messages) {
+    for (const block of message.content) {
+      if (block.type === 'text') {
+        items.push(
+          message.role === 'user'
+            ? { kind: 'user', id: newId(), text: block.text }
+            : {
+                kind: 'assistant',
+                id: newId(),
+                text: block.text,
+                streaming: false,
+              },
+        )
+      } else if (block.type === 'tool_use') {
+        items.push({
+          kind: 'tool',
+          id: block.id,
+          name: block.name,
+          input: block.input,
+          status: 'running',
+          agentId: 'main',
+        })
+      } else if (block.type === 'tool_result') {
+        const tool = items.find(
+          (item) => item.kind === 'tool' && item.id === block.toolUseId,
+        )
+        if (tool?.kind === 'tool') {
+          tool.status = block.isError ? 'error' : 'done'
+          tool.result = block.content
+        }
+      }
+    }
+  }
+  return items
+}
+
 export function notice(
   text: string,
   level: 'info' | 'error' = 'info',
````

### `src/commands/commands.test.ts` (cambios)

````diff
@@ -11,12 +11,13 @@ import { loadCustomCommands } from './custom.ts'
 import { parseCommand } from './index.ts'
 
 let dir: string
+const realHome = process.env.KYUBI_HOME
 beforeEach(async () => {
   dir = await mkdtemp(join(tmpdir(), 'kyubi-commands-'))
   process.env.KYUBI_HOME = join(dir, 'home')
 })
 afterEach(async () => {
-  delete process.env.KYUBI_HOME
+  process.env.KYUBI_HOME = realHome
   await rm(dir, { recursive: true, force: true })
 })
 
@@ -32,7 +33,11 @@ function harness(
 }
 
 async function submit(h: Harness, text: string): Promise<AgentEvent[]> {
-  return Array.fromAsync(h.submit(text, new AbortController().signal))
+  const events = await Array.fromAsync(
+    h.submit(text, new AbortController().signal),
+  )
+  await h.session.flush() // antes de que afterEach borre la carpeta
+  return events
 }
 
 const notices = (events: AgentEvent[]) =>
@@ -66,7 +71,7 @@ test('/clear borra la conversación', async () => {
   expect(h.agent.messages).toHaveLength(2)
   const events = await submit(h, '/clear')
   expect(h.agent.messages).toHaveLength(0)
-  expect(events.some((e) => e.type === 'cleared')).toBe(true)
+  expect(events.some((e) => e.type === 'session_loaded')).toBe(true)
 })
 
 test('/model cambia de modelo conservando la conversación', async () => {
````

### `src/core/config.test.ts` (cambios)

````diff
@@ -10,13 +10,14 @@ import {
 } from './config.ts'
 
 let dir: string
+const realHome = process.env.KYUBI_HOME
 
 beforeEach(async () => {
   dir = await mkdtemp(join(tmpdir(), 'kyubi-config-'))
   process.env.KYUBI_HOME = join(dir, 'home')
 })
 afterEach(async () => {
-  delete process.env.KYUBI_HOME
+  process.env.KYUBI_HOME = realHome
   await rm(dir, { recursive: true, force: true })
 })
 
````

### `src/core/context.test.ts` (archivo completo)

````ts
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildSystemPrompt, loadInstructions } from './context.ts'

let dir: string
const realHome = process.env.KYUBI_HOME

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kyubi-context-'))
  process.env.KYUBI_HOME = join(dir, 'home')
  Bun.spawnSync(['git', 'init', '-q', '-b', 'main'], { cwd: join(dir) })
})
afterEach(async () => {
  process.env.KYUBI_HOME = realHome
  await rm(dir, { recursive: true, force: true })
})

test('carga las instrucciones globales y del proyecto, de general a específico', async () => {
  await Bun.write(join(dir, 'home/KYUBI.md'), 'global')
  await Bun.write(join(dir, 'AGENTS.md'), 'raíz')
  await mkdir(join(dir, 'pkg/sub'), { recursive: true })
  await Bun.write(join(dir, 'pkg/KYUBI.md'), 'paquete')
  const files = await loadInstructions(join(dir, 'pkg/sub'))
  expect(files.map((f) => f.content)).toEqual(['global', 'raíz', 'paquete'])
})

test('el system prompt incluye las instrucciones y el entorno', async () => {
  await Bun.write(join(dir, 'KYUBI.md'), 'Responde siempre en español.')
  const prompt = await buildSystemPrompt(dir)
  expect(prompt).toStartWith('Eres kyubi')
  expect(prompt).toContain('Responde siempre en español.')
  expect(prompt).toContain(`Directorio de trabajo: ${dir}`)
  expect(prompt).toContain('rama: main')
  expect(prompt).toContain('?? KYUBI.md')
})
````

### `src/session/store.test.ts` (nuevo)

````ts
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { appendFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigSchema } from '../core/config.ts'
import { userMessage } from '../core/types.ts'
import { Harness } from '../harness.ts'
import { MockProvider } from '../providers/mock.ts'
import { SessionStore } from './store.ts'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kyubi-session-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

test('no crea el archivo hasta la primera entrada', async () => {
  const store = SessionStore.create(dir)
  await store.flush()
  expect(await Bun.file(store.path).exists()).toBe(false)
  store.append({ type: 'message', message: userMessage('hola') })
  await store.flush()
  expect(await Bun.file(store.path).exists()).toBe(true)
})

test('guarda y vuelve a cargar los mensajes en orden', async () => {
  const store = SessionStore.create(dir)
  const a = userMessage('uno')
  const b = userMessage('dos')
  store.append({ type: 'message', message: a })
  store.append({
    type: 'usage',
    usage: { inputTokens: 1, outputTokens: 1 },
    model: 'm',
  })
  store.append({ type: 'message', message: b })
  await store.flush()
  const loaded = await SessionStore.open(store.path)
  expect(loaded.messages()).toEqual([a, b])
  expect(loaded.all().map((e) => e.parentId)).toEqual([
    null,
    a.id,
    loaded.all()[1]!.id,
  ])
})

test('ignora una última línea rota (crash a mitad de escritura)', async () => {
  const store = SessionStore.create(dir)
  store.append({ type: 'message', message: userMessage('ok') })
  await store.flush()
  await appendFile(store.path, '{"id":"x","type":"mess')
  expect((await SessionStore.open(store.path)).messages()).toHaveLength(1)
})

test('find acepta el comienzo del id y latest devuelve la más reciente', async () => {
  const first = SessionStore.create(dir)
  first.append({ type: 'message', message: userMessage('1') })
  await first.flush()
  await Bun.sleep(10)
  const second = SessionStore.create(dir)
  second.append({ type: 'message', message: userMessage('2') })
  await second.flush()
  expect((await SessionStore.find(dir, first.id.slice(0, 8))).id).toBe(first.id)
  expect((await SessionStore.latest(dir))!.id).toBe(second.id)
})

test('el harness guarda la conversación y --continue la retoma', async () => {
  const config = ConfigSchema.parse({ provider: 'mock' })
  const h1 = new Harness({ config, cwd: dir, provider: new MockProvider() })
  await Array.fromAsync(
    h1.submit('me llamo Sergio', new AbortController().signal),
  )
  await h1.session.flush()

  const resumed = await SessionStore.latest(dir)
  const h2 = new Harness({
    config,
    cwd: dir,
    provider: new MockProvider(),
    session: resumed!,
  })
  expect(h2.agent.messages).toEqual(h1.agent.messages)
  expect(h2.session.id).toBe(h1.session.id)
})
````

## Comprueba

```bash
bun test                                         # 88 tests
bun src/cli.ts -p "me llamo Sergio" --provider openai
bun src/cli.ts -c -p "¿cómo me llamo?" --provider openai
```

## Para entender (y trampas)

- **`src/test-setup.ts`** se carga antes de los tests y apunta `KYUBI_HOME` a una carpeta temporal. Sin él, los tests escribirían sesiones en tu `~/.kyubi` real. Los tests que cambian `KYUBI_HOME` restauran el valor anterior al terminar.
- Las escrituras se encadenan en una promesa (`writing`) para que nunca se mezclen ni se desordenen. Un fallo de disco no tumba el agente: `flush()` lo lanza cuando alguien espera.

---

[← Paso 16](16-comandos.md) · [Índice](../ROADMAP.md) · [Paso 18 →](18-gestion-sesiones.md)
