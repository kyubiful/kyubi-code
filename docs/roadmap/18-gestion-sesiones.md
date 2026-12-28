[← Paso 17](17-sesiones.md) · [Índice](../ROADMAP.md) · [Paso 19 →](19-compaction.md)

# Paso 18 — Gestión de sesiones: títulos, fork, rewind y checkpoints

*Fase E — Sesiones*

**Objetivo**: manejar las sesiones como un usuario avanzado.

- **Títulos**: tras la primera respuesta, el harness pide al modelo un título corto en segundo plano (llamada barata, sin tools) y lo guarda como entrada `meta`. `/rename` lo cambia.
- **Listado**: `listSessions` calcula los metadatos leyendo cada JSONL; no hay otra fuente de verdad que mantener. `kyubi sessions` en la CLI; `/resume` abre un selector.
- **Selector genérico**: `CommandContext.select(titulo, opciones)` emite un `select_request` (mismo patrón que los permisos) y la TUI lo muestra con `SelectDialog`. En headless se elige por número.
- **Fork**: `/fork` copia la rama activa a una sesión nueva (con `parentSessionId`) y sigue en ella.
- **Rewind**: `/rewind` (o doble Esc) elige un mensaje tuyo anterior. Se añade una entrada `rewind` **que cuelga del punto anterior a ese mensaje**: como es la última entrada, la rama activa pasa a ser ese punto, y lo posterior queda en el archivo como rama muerta.
- **Checkpoints**: cada `write`/`edit` emite un evento `file_changed` (por el mismo canal que el resto, así llega a la sesión en orden) y se guarda como entrada `checkpoint` con el contenido anterior del archivo. El rewind puede deshacer la conversación, el código o ambos, restaurando los archivos del cambio más nuevo al más antiguo.
- **Exportar**: `/export` genera un Markdown legible. **Limpieza**: al arrancar se borran las sesiones con más de `sessions.retentionDays` días (30 por defecto; 0 = nunca).

## Instala

No hay dependencias nuevas en este paso.

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `src/cli.ts` (cambios)

````diff
@@ -22,6 +22,7 @@ if (values.help) {
   console.log(`Uso: kyubi [opciones]
        kyubi login <provider>
        kyubi logout <provider>
+       kyubi sessions [rm <id>]
 
   -p, --print <prompt>    Modo headless: ejecuta el prompt e imprime la respuesta
       --provider <id>     Provider a usar (por defecto: el de la config, o openai)
@@ -50,6 +51,18 @@ try {
     console.log(
       removed ? `Sesión cerrada en ${arg}` : `No había sesión en ${arg}`,
     )
+  } else if (command === 'sessions') {
+    const { deleteSession, listSessions } = await import('./session/manager.ts')
+    if (arg === 'rm') {
+      const id = positionals[2]
+      if (!id) throw new Error('Uso: kyubi sessions rm <id>')
+      console.log(`Borrada: ${await deleteSession(process.cwd(), id)}`)
+    } else {
+      for (const session of await listSessions(process.cwd())) {
+        const date = new Date(session.updatedAt).toLocaleString()
+        console.log(`${session.id.slice(0, 8)}  ${date}  ${session.title}`)
+      }
+    }
   } else if (command) {
     throw new Error(`Comando desconocido: ${command}. Usa kyubi --help`)
   } else if (values.print !== undefined) {
````

### `src/harness.ts` (cambios)

````diff
@@ -19,9 +19,15 @@ import { Permissions, type PermissionMode } from './core/permissions.ts'
 import { findModel, type ModelInfo, type Provider } from './core/provider.ts'
 import { TaskStore } from './core/tasks.ts'
 import { errorMessage, ToolRegistry } from './core/tools.ts'
-import type { Message } from './core/types.ts'
+import { messageText, newId, type Message } from './core/types.ts'
 import { UsageTracker } from './core/usage.ts'
 import { createProvider } from './providers/index.ts'
+import {
+  checkpointsAfter,
+  restoreCheckpoints,
+  type RewindMode,
+} from './session/checkpoints.ts'
+import { cleanupSessions, generateTitle } from './session/manager.ts'
 import { SessionStore } from './session/store.ts'
 import { echoTool } from './tools/echo.ts'
 import { builtinTools } from './tools/index.ts'
@@ -60,6 +66,8 @@ export class Harness {
   model: ModelInfo
   agent: Agent
   session: SessionStore
+  private lastMessageId: string | null = null
+  private titlePending: Promise<void> | null = null
 
   // Carga la configuración y crea el harness (lo que usan la CLI y la TUI)
   static async create(opts: CreateOptions): Promise<Harness> {
@@ -67,6 +75,7 @@ export class Harness {
     const config = await loadConfig(cwd, opts.overrides)
     const system = await buildSystemPrompt(cwd)
     const commands = await loadCustomCommands(cwd)
+    await cleanupSessions(cwd, config.sessions.retentionDays)
     let session: SessionStore | undefined
     if (opts.resume === 'latest') {
       session = (await SessionStore.latest(cwd)) ?? undefined
@@ -174,6 +183,49 @@ export class Harness {
     this.agent = this.createAgent(session.messages())
   }
 
+  // Copia la conversación a una sesión nueva y sigue en ella
+  fork(): void {
+    const title = this.session.title
+    this.loadSession(this.session.fork())
+    if (title) this.rename(`${title} (fork)`)
+  }
+
+  rename(title: string): void {
+    this.session.append({ type: 'meta', key: 'title', value: title })
+  }
+
+  // Vuelve a antes del mensaje del usuario `messageId`.
+  // - conversation: la rama activa pasa a ser ese punto (lo posterior queda en el
+  //   archivo como rama muerta)
+  // - code: restaura los archivos que se cambiaron desde ese mensaje
+  async rewind(
+    messageId: string,
+    mode: RewindMode,
+  ): Promise<{ restored: string[]; text: string }> {
+    const branch = this.session.branch()
+    const target = branch.find((entry) => entry.id === messageId)
+    if (target?.type !== 'message')
+      throw new Error(`No existe el mensaje ${messageId}`)
+
+    let restored: string[] = []
+    if (mode !== 'conversation') {
+      restored = await restoreCheckpoints(checkpointsAfter(branch, messageId))
+    }
+    if (mode !== 'code') {
+      // La entrada `rewind` cuelga del punto anterior al mensaje: es la nueva hoja
+      this.session.append({ type: 'rewind' }, target.parentId)
+      this.tasks.tasks = this.session.tasks()
+      this.agent = this.createAgent(this.session.messages())
+    }
+    return { restored, text: messageText(target.message) }
+  }
+
+  // Espera a que terminen las escrituras pendientes (título incluido)
+  async flush(): Promise<void> {
+    await this.titlePending
+    await this.session.flush()
+  }
+
   // Lo que pasa cuando el usuario envía un mensaje (o un /comando)
   async *submit(text: string, signal: AbortSignal): AsyncIterable<AgentEvent> {
     const command = parseCommand(text)
@@ -194,6 +246,16 @@ export class Harness {
     switch (event.type) {
       case 'message_added':
         this.session.append({ type: 'message', message: event.message })
+        this.lastMessageId = event.message.id
+        if (event.message.role === 'assistant') this.ensureTitle()
+        break
+      case 'file_changed':
+        // Asociado al mensaje del asistente que pidió el cambio
+        this.session.append({
+          type: 'checkpoint',
+          messageId: this.lastMessageId ?? '',
+          changes: [event.change],
+        })
         break
       case 'usage':
         this.usage.add(event.usage)
@@ -209,6 +271,23 @@ export class Harness {
     }
   }
 
+  // Tras la primera respuesta, se pide un título en segundo plano
+  private ensureTitle(): void {
+    if (this.session.title || this.titlePending) return
+    const first = this.session.messages().find((m) => m.role === 'user')
+    if (!first) return
+    const session = this.session
+    this.titlePending = generateTitle(
+      this.provider,
+      this.model.id,
+      messageText(first),
+    ).then((title) => {
+      if (!session.title)
+        session.append({ type: 'meta', key: 'title', value: title })
+      this.titlePending = null
+    })
+  }
+
   // Ejecuta un comando; su salida llega como eventos `notice`.
   // Devuelve el prompt a enviar al agente si el comando lo pide.
   private async *runCommand(
@@ -219,7 +298,7 @@ export class Harness {
     const emit = (body: AgentEventBody) =>
       channel.push({ ...body, agentId: 'main' })
     let prompt: string | undefined
-    const sessionBefore = this.session
+    const agentBefore = this.agent
 
     this.commands
       .get(name)!
@@ -227,10 +306,19 @@ export class Harness {
         args,
         harness: this,
         print: (text, level = 'info') => emit({ type: 'notice', level, text }),
+        select: (title, options) => {
+          if (!this.permissions.interactive) return Promise.resolve(null)
+          const { promise, resolve } = Promise.withResolvers<number | null>()
+          emit({
+            type: 'select_request',
+            request: { requestId: newId(), title, options, respond: resolve },
+          })
+          return promise
+        },
       })
       .then((result) => {
-        // /clear, /resume...: si cambió la sesión, la UI tiene que redibujarse
-        if (this.session !== sessionBefore) {
+        // /clear, /resume, /rewind...: si cambió el agente, la UI se redibuja
+        if (this.agent !== agentBefore) {
           emit({ type: 'session_loaded', messages: this.agent.messages })
         }
         if (result.type === 'prompt') prompt = result.prompt
````

### `src/headless.ts` (cambios)

````diff
@@ -3,6 +3,7 @@
 // redirigir la respuesta a un archivo sin mezclarla con el progreso.
 import { createInterface } from 'node:readline/promises'
 import type { PermissionMode, PermissionRequest } from './core/permissions.ts'
+import type { SelectRequest } from './core/events.ts'
 import type { QuestionAnswer, QuestionRequest } from './core/questions.ts'
 import { formatTokens } from './core/usage.ts'
 import { Harness } from './harness.ts'
@@ -53,6 +54,9 @@ export async function runHeadless(opts: HeadlessOptions): Promise<void> {
       case 'question_request':
         await askQuestions(ev.request)
         break
+      case 'select_request':
+        await askSelect(ev.request)
+        break
       case 'tasks_updated':
         console.error(
           `Tareas: ${ev.tasks.map((t) => `${t.id}:${t.status}`).join(' ')}`,
@@ -77,7 +81,7 @@ export async function runHeadless(opts: HeadlessOptions): Promise<void> {
     `tokens: in ${formatTokens(total.inputTokens)} (cached ${formatTokens(total.cachedTokens ?? 0)})` +
       ` / out ${formatTokens(total.outputTokens)} — ${context.percent}% de contexto`,
   )
-  await harness.session.flush()
+  await harness.flush()
   console.error(`sesión: ${harness.session.id}`)
   if (!ok) process.exitCode = 1
 }
@@ -126,3 +130,19 @@ async function askQuestions(request: QuestionRequest): Promise<void> {
   rl.close()
   request.respond(answers)
 }
+
+async function askSelect(request: SelectRequest): Promise<void> {
+  console.error(`\n${request.title}`)
+  request.options.forEach((option, i) => {
+    const desc = option.description ? ` — ${option.description}` : ''
+    console.error(`  ${i + 1}. ${option.label}${desc}`)
+  })
+  const rl = createInterface({ input: process.stdin, output: process.stderr })
+  const answer = Number(
+    (await rl.question('Número (vacío = cancelar): ')).trim(),
+  )
+  rl.close()
+  request.respond(
+    answer >= 1 && answer <= request.options.length ? answer - 1 : null,
+  )
+}
````

### `src/commands/builtin.ts` (archivo completo)

````ts
// Comandos que vienen con kyubi. Los pasos siguientes añaden más.
import { configPaths } from '../core/config.ts'
import type { PermissionMode } from '../core/permissions.ts'
import { messageText } from '../core/types.ts'
import { providerIds } from '../providers/index.ts'
import { resolve } from 'node:path'
import { checkpointsAfter, type RewindMode } from '../session/checkpoints.ts'
import {
  deleteSession,
  exportMarkdown,
  listSessions,
} from '../session/manager.ts'
import { SessionStore } from '../session/store.ts'
import type { Command } from './types.ts'

const handled = { type: 'handled' } as const

export function builtinCommands(): Command[] {
  return [
    {
      name: 'help',
      description: 'Lista los comandos disponibles',
      source: 'builtin',
      async run({ harness, print }) {
        const lines = harness.commands.list().map((command) => {
          const args = command.argsHint ? ` ${command.argsHint}` : ''
          const source =
            command.source === 'builtin' ? '' : ` (${command.source})`
          return `/${command.name}${args} — ${command.description}${source}`
        })
        print(lines.join('\n'))
        return handled
      },
    },
    {
      name: 'clear',
      description: 'Empieza una conversación nueva',
      source: 'builtin',
      async run({ harness, print }) {
        harness.clear()
        print('Conversación nueva')
        return handled
      },
    },
    {
      name: 'model',
      description: 'Muestra o cambia el modelo (provider/modelo o modelo)',
      argsHint: '[provider/modelo]',
      source: 'builtin',
      async run({ args, harness, print }) {
        if (!args) {
          const models = harness.provider
            .models()
            .map(
              (m) =>
                `${m.id === harness.model.id ? '❯' : ' '} ${m.id} — ${m.name}`,
            )
          print(
            `Modelo actual: ${harness.provider.id}/${harness.model.id}\n\n${models.join('\n')}\n\nProviders: ${providerIds.join(', ')}`,
          )
          return handled
        }
        harness.switchModel(args)
        print(`Modelo: ${harness.provider.id}/${harness.model.id}`)
        return handled
      },
    },
    {
      name: 'mode',
      description: 'Cambia el modo de permisos',
      argsHint: '<default|acceptEdits|plan>',
      source: 'builtin',
      async run({ args, harness, print }) {
        const modes: PermissionMode[] = ['default', 'acceptEdits', 'plan']
        if (!modes.includes(args as PermissionMode)) {
          print(
            `Modo actual: ${harness.permissions.mode}. Opciones: ${modes.join(', ')}`,
          )
          return handled
        }
        harness.permissions.mode = args as PermissionMode
        print(`Modo: ${args}`)
        return handled
      },
    },
    {
      name: 'permissions',
      description: 'Muestra las reglas de permisos',
      source: 'builtin',
      async run({ harness, print }) {
        const { allow, ask, deny } = harness.config.permissions
        const list = (rules: string[]) =>
          rules.length ? rules.join(', ') : '(ninguna)'
        print(
          `Modo: ${harness.permissions.mode}\nallow: ${list(allow)}\nask: ${list(ask)}\ndeny: ${list(deny)}\n\nLas reglas de "permitir siempre" se guardan en ${configPaths(harness.cwd).local}`,
        )
        return handled
      },
    },
    {
      name: 'config',
      description: 'Muestra la configuración efectiva y de dónde se carga',
      source: 'builtin',
      async run({ harness, print }) {
        const paths = configPaths(harness.cwd)
        print(
          `Archivos (de menor a mayor prioridad):\n  ${paths.user}\n  ${paths.project}\n  ${paths.local}\n\n${JSON.stringify(harness.config, null, 2)}`,
        )
        return handled
      },
    },
    {
      name: 'login',
      description: 'Inicia sesión en un provider',
      argsHint: '<provider>',
      source: 'builtin',
      async run({ args, print }) {
        if (!args) {
          print('Uso: /login <provider>', 'error')
          return handled
        }
        const { loginProvider } = await import('../providers/index.ts')
        await loginProvider(args, print)
        print(`Sesión iniciada en ${args}`)
        return handled
      },
    },
    {
      name: 'resume',
      description: 'Retoma una sesión anterior',
      argsHint: '[id]',
      source: 'builtin',
      async run({ args, harness, print, select }) {
        let id = args
        if (!id) {
          const sessions = (await listSessions(harness.cwd)).filter(
            (s) => s.id !== harness.session.id,
          )
          if (!sessions.length) {
            print('No hay otras sesiones en este proyecto')
            return handled
          }
          const index = await select(
            'Retomar sesión',
            sessions.slice(0, 20).map((session) => ({
              label: session.title,
              description: `${session.id.slice(0, 8)} · ${new Date(session.updatedAt).toLocaleString()} · ${session.messageCount} mensajes`,
            })),
          )
          if (index === null) return handled
          id = sessions[index]!.id
        }
        harness.loadSession(await SessionStore.find(harness.cwd, id))
        print(`Sesión retomada: ${harness.session.title ?? harness.session.id}`)
        return handled
      },
    },
    {
      name: 'rename',
      description: 'Cambia el título de la sesión',
      argsHint: '<título>',
      source: 'builtin',
      async run({ args, harness, print }) {
        if (!args) {
          print('Uso: /rename <título>', 'error')
          return handled
        }
        harness.rename(args)
        print(`Sesión renombrada: ${args}`)
        return handled
      },
    },
    {
      name: 'delete',
      description: 'Borra una sesión guardada (sin id, la actual)',
      argsHint: '[id]',
      source: 'builtin',
      async run({ args, harness, print }) {
        const id = await deleteSession(
          harness.cwd,
          args || harness.session.id,
        ).catch(() => null)
        if (!args || id === harness.session.id) harness.clear()
        print(
          id ? `Sesión ${id.slice(0, 8)} borrada` : 'No había nada que borrar',
        )
        return handled
      },
    },
    {
      name: 'fork',
      description: 'Copia la conversación a una sesión nueva y sigue en ella',
      source: 'builtin',
      async run({ harness, print }) {
        const original = harness.session.id
        harness.fork()
        print(
          `Nueva sesión ${harness.session.id.slice(0, 8)} (copia de ${original.slice(0, 8)})`,
        )
        return handled
      },
    },
    {
      name: 'rewind',
      description:
        'Vuelve a un mensaje anterior (y opcionalmente deshace los cambios de archivos)',
      source: 'builtin',
      async run({ harness, print, select }) {
        // Mensajes escritos por el usuario en la rama activa, del más reciente al más antiguo
        const branch = harness.session.branch()
        const prompts = branch
          .flatMap((entry) => (entry.type === 'message' ? [entry.message] : []))
          .filter(
            (m) =>
              m.role === 'user' && m.content.some((b) => b.type === 'text'),
          )
          .reverse()
        if (!prompts.length) {
          print('No hay mensajes a los que volver')
          return handled
        }
        const index = await select(
          'Volver a antes de este mensaje',
          prompts
            .slice(0, 20)
            .map((m) => ({ label: messageText(m).slice(0, 70) })),
        )
        if (index === null) return handled
        const target = prompts[index]!

        let mode: RewindMode = 'conversation'
        const changes = checkpointsAfter(branch, target.id)
        if (changes.length) {
          const modes: RewindMode[] = ['both', 'conversation', 'code']
          const choice = await select('¿Qué quieres deshacer?', [
            {
              label: 'Conversación y código',
              description: `${changes.length} cambio/s de archivos`,
            },
            {
              label: 'Solo la conversación',
              description: 'los archivos se quedan como están',
            },
            {
              label: 'Solo el código',
              description: 'la conversación sigue igual',
            },
          ])
          if (choice === null) return handled
          mode = modes[choice]!
        }
        const { restored, text } = await harness.rewind(target.id, mode)
        if (restored.length) {
          print(
            `Archivos restaurados:\n${restored.map((path) => `  ${path}`).join('\n')}`,
          )
          print(
            'Ojo: lo que hiciera bash (rm, mv, instalar paquetes...) no se puede deshacer',
          )
        }
        if (mode !== 'code') print(`Has vuelto a antes de: "${text}"`)
        return handled
      },
    },
    {
      name: 'export',
      description: 'Guarda la conversación como Markdown',
      argsHint: '[archivo]',
      source: 'builtin',
      async run({ args, harness, print }) {
        const path = resolve(
          harness.cwd,
          args || `kyubi-${harness.session.id.slice(0, 8)}.md`,
        )
        await Bun.write(path, exportMarkdown(harness.session))
        print(`Exportado a ${path}`)
        return handled
      },
    },
    {
      name: 'tasks',
      description: 'Muestra la lista de tareas',
      source: 'builtin',
      async run({ harness, print }) {
        print(harness.tasks.format())
        return handled
      },
    },
  ]
}
````

### `src/commands/types.ts` (archivo completo)

````ts
import type { Harness } from '../harness.ts'

export type CommandContext = {
  args: string // lo que va después de "/nombre "
  harness: Harness
  print(text: string, level?: 'info' | 'error'): void // la TUI y el headless lo pintan distinto
  // Pide al usuario que elija una opción (devuelve su índice, o null si cancela)
  select(
    title: string,
    options: { label: string; description?: string }[],
  ): Promise<number | null>
}

export type CommandResult =
  | { type: 'handled' } // el comando ha hecho su trabajo (p.ej. /clear)
  | { type: 'prompt'; prompt: string } // enviar este texto al agente (comandos .md)

export type Command = {
  name: string
  description: string
  argsHint?: string // "<modelo>", para el autocompletado
  source: 'builtin' | 'user' | 'project'
  run(ctx: CommandContext): Promise<CommandResult>
}
````

### `src/core/agent.ts` (cambios)

````diff
@@ -332,6 +332,8 @@ export class Agent implements AgentRunner {
       signal,
       agentId: this.id,
       emit,
+      // Los cambios de archivos viajan como eventos: así llegan a la sesión en orden
+      recordFileChange: (change) => emit({ type: 'file_changed', change }),
       ask: interactive
         ? {
             question: (questions) =>
````

### `src/core/config.ts` (cambios)

````diff
@@ -21,6 +21,11 @@ export const ConfigSchema = z.object({
   hooks: z.record(z.string(), z.unknown()).default({}), // se refina en el paso 20
   mcpServers: z.record(z.string(), z.unknown()).default({}), // se refina en el paso 22
   env: z.record(z.string(), z.string()).default({}), // variables para los comandos
+  sessions: z
+    .object({
+      retentionDays: z.number().int().min(0).default(30), // 0 = no borrar nunca
+    })
+    .prefault({}),
 })
 
 export type Config = z.infer<typeof ConfigSchema>
````

### `src/core/events.ts` (archivo completo)

````ts
// Todo lo que pasa dentro del agente sale como un evento. La UI, el modo headless,
// las sesiones y los tests solo escuchan eventos: ninguno conoce el loop por dentro.
import type { PermissionRequest } from './permissions.ts'
import type { StopReason } from './provider.ts'
import type { QuestionRequest } from './questions.ts'
import type { Task } from './tasks.ts'
import type { FileChange } from './tools.ts'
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
  | { type: 'file_changed'; change: FileChange } // write/edit: se guarda como checkpoint
  | { type: 'select_request'; request: SelectRequest } // un /comando pide elegir algo

// Elegir una opción de una lista (lo usan /resume, /rewind...)
export type SelectRequest = {
  requestId: string
  title: string
  options: { label: string; description?: string }[]
  respond(index: number | null): void // null = cancelado
}

// parentAgentId lo usan los subagentes (paso 23)
type EventBase = { agentId: string; parentAgentId?: string }

export type AgentEvent = EventBase & AgentEventBody
````

### `src/session/checkpoints.ts` (nuevo)

````ts
// Deshacer cambios de archivos. Cada write/edit guarda una entrada `checkpoint`
// con el contenido previo del archivo; el rewind las recorre al revés y lo restaura.
// Limitación: lo que haga `bash` (rm, mv, sed...) no queda registrado.
import { rm } from 'node:fs/promises'
import type { FileChange } from '../core/tools.ts'
import type { SessionEntry } from './types.ts'

export type Checkpoint = { messageId: string; changes: FileChange[] }

export type RewindMode = 'conversation' | 'code' | 'both'

// Checkpoints de la rama que están DESPUÉS de la entrada `entryId`
export function checkpointsAfter(
  branch: SessionEntry[],
  entryId: string,
): Checkpoint[] {
  const index = branch.findIndex((entry) => entry.id === entryId)
  return branch
    .slice(index + 1)
    .flatMap((entry) => (entry.type === 'checkpoint' ? [entry] : []))
    .map(({ messageId, changes }) => ({ messageId, changes }))
}

// Restaura los archivos, del cambio más nuevo al más antiguo. Devuelve las rutas tocadas.
export async function restoreCheckpoints(
  checkpoints: Checkpoint[],
): Promise<string[]> {
  const changes = checkpoints
    .flatMap((checkpoint) => checkpoint.changes)
    .reverse()
  for (const change of changes) {
    if (change.before === null)
      await rm(change.path, { force: true }) // no existía
    else await Bun.write(change.path, change.before)
  }
  return [...new Set(changes.map((change) => change.path))]
}
````

### `src/session/manager.ts` (nuevo)

````ts
// Operaciones sobre las sesiones guardadas: listar, borrar, limpiar, exportar y titular.
import { rm } from 'node:fs/promises'
import type { Provider } from '../core/provider.ts'
import { messageText, newId, userMessage } from '../core/types.ts'
import { listSessionFiles, SessionStore } from './store.ts'

export type SessionMeta = {
  id: string
  title: string
  cwd: string
  model?: string
  createdAt: string
  updatedAt: string
  messageCount: number
  parentSessionId?: string // fork o subagente (paso 23)
}

// SessionMeta se CALCULA leyendo el JSONL: no es otra fuente de verdad que mantener.
// Si con cientos de sesiones el listado va lento, se podría cachear en un index.json.
export async function listSessions(cwd: string): Promise<SessionMeta[]> {
  const files = await listSessionFiles(cwd)
  const metas = await Promise.all(
    files.map(async (file) => {
      try {
        const store = await SessionStore.open(file.path)
        const messages = store.messages()
        const usage = store.all().findLast((e) => e.type === 'usage')
        return {
          id: store.id,
          title:
            store.title ?? preview(messages[0] ? messageText(messages[0]) : ''),
          cwd: store.header.cwd,
          model: usage?.type === 'usage' ? usage.model : undefined,
          createdAt: store.header.createdAt,
          updatedAt: file.mtime.toISOString(),
          messageCount: messages.length,
          parentSessionId: store.header.parentSessionId,
        } satisfies SessionMeta
      } catch {
        return null // archivo corrupto: no se lista
      }
    }),
  )
  return metas.filter((meta) => meta !== null)
}

export async function deleteSession(
  cwd: string,
  idOrPrefix: string,
): Promise<string> {
  const store = await SessionStore.find(cwd, idOrPrefix)
  await rm(store.path, { force: true })
  return store.id
}

// Borra las sesiones que llevan más de `days` días sin tocarse (0 = nunca)
export async function cleanupSessions(
  cwd: string,
  days: number,
): Promise<number> {
  if (days <= 0) return 0
  const limit = Date.now() - days * 24 * 3600_000
  const old = (await listSessionFiles(cwd)).filter(
    (file) => file.mtime.getTime() < limit,
  )
  await Promise.all(old.map((file) => rm(file.path, { force: true })))
  return old.length
}

// Markdown legible de la rama activa
export function exportMarkdown(store: SessionStore): string {
  const lines = [`# ${store.title ?? 'Sesión'} (${store.id})`, '']
  for (const message of store.messages()) {
    for (const block of message.content) {
      if (block.type === 'text') {
        lines.push(
          message.role === 'user'
            ? `## Usuario\n\n${block.text}`
            : `## Asistente\n\n${block.text}`,
          '',
        )
      } else if (block.type === 'tool_use') {
        lines.push(
          `> 🔧 **${block.name}** \`${JSON.stringify(block.input)}\``,
          '',
        )
      } else if (block.type === 'tool_result') {
        const content =
          block.content.length > 2000
            ? `${block.content.slice(0, 2000)}\n...`
            : block.content
        lines.push('```', content, '```', '')
      }
    }
  }
  return lines.join('\n')
}

// Pide al modelo un título corto. Es una llamada barata: sin tools ni historial.
export async function generateTitle(
  provider: Provider,
  model: string,
  firstMessage: string,
): Promise<string> {
  let title = ''
  // El mock tiene un guion fijo: si le pidiéramos el título, gastaríamos un turno del guion
  if (provider.id === 'mock') return preview(firstMessage)
  try {
    const stream = provider.stream(
      {
        model,
        system:
          'Genera un título de 3 a 6 palabras para una conversación que empieza con el mensaje del usuario. Responde solo con el título, sin comillas ni punto final.',
        messages: [userMessage(firstMessage.slice(0, 2000))],
        tools: [],
        sessionId: newId(),
      },
      AbortSignal.timeout(30_000),
    )
    for await (const event of stream) {
      if (event.type === 'text_delta') title += event.text
    }
  } catch {
    // Sin título del modelo: se usa el comienzo del mensaje
  }
  return preview(title.trim().split('\n')[0] || firstMessage)
}

function preview(text: string): string {
  const line = text.replaceAll('\n', ' ').trim()
  return line.length > 60 ? `${line.slice(0, 59)}…` : line || '(vacía)'
}
````

### `src/session/store.ts` (cambios)

````diff
@@ -91,13 +91,23 @@ export class SessionStore {
     return newest ? SessionStore.open(newest.path) : null
   }
 
-  append(body: SessionEntryBody): SessionEntry {
+  // Añade una entrada. Por defecto cuelga de la hoja actual; con `parentId`
+  // se puede colgar de otro punto del árbol (rewind, paso 18).
+  append(
+    body: SessionEntryBody,
+    parentId: string | null = this.leafId,
+  ): SessionEntry {
     const entry = {
       id: body.type === 'message' ? body.message.id : newId(),
-      parentId: this.leafId,
+      parentId,
       timestamp: new Date().toISOString(),
       ...body,
     } as SessionEntry
+    this.write(entry)
+    return entry
+  }
+
+  private write(entry: SessionEntry) {
     this.index(entry)
     const line = `${JSON.stringify(entry)}\n`
     // Las escrituras se encadenan para que nunca se mezclen ni se desordenen
@@ -114,7 +124,26 @@ export class SessionStore {
       .catch((error) => {
         this.writeError = error
       })
-    return entry
+  }
+
+  // Sesión nueva con una copia de la rama activa (hasta `uptoId`, incluido)
+  fork(uptoId: string | null = this.leafId): SessionStore {
+    const forked = SessionStore.create(this.header.cwd, {
+      parentSessionId: this.id,
+    })
+    for (const entry of this.branch(uptoId)) {
+      if (entry.type !== 'rewind')
+        forked.write({ ...entry, parentId: forked.leafId })
+    }
+    return forked
+  }
+
+  // Título: el último `meta` de tipo title (generado o puesto con /rename)
+  get title(): string | undefined {
+    const meta = this.entries.findLast(
+      (e) => e.type === 'meta' && e.key === 'title',
+    )
+    return meta?.type === 'meta' ? String(meta.value) : undefined
   }
 
   // Espera a que se hayan escrito todas las entradas (antes de salir, en tests...)
````

### `src/ui/app.tsx` (cambios)

````diff
@@ -4,6 +4,7 @@ import { SyntaxStyle, type TextareaRenderable } from '@opentui/core'
 import { render, useKeyboard, useRenderer } from '@opentui/solid'
 import { createSignal, For, Index, Show } from 'solid-js'
 import type { Command } from '../commands/types.ts'
+import type { SelectRequest } from '../core/events.ts'
 import type { PermissionRequest } from '../core/permissions.ts'
 import type { QuestionRequest } from '../core/questions.ts'
 import type { Task } from '../core/tasks.ts'
@@ -12,12 +13,14 @@ import { Harness } from '../harness.ts'
 import { ChatItemView } from './components/chat-item.tsx'
 import { PermissionDialog } from './components/permission-dialog.tsx'
 import { QuestionDialog } from './components/question-dialog.tsx'
+import { SelectDialog } from './components/select-dialog.tsx'
 import { itemsFromMessages, notice, reduce, type ChatItem } from './store.ts'
 import { theme } from './theme.ts'
 
 type Dialog =
   | { kind: 'permission'; request: PermissionRequest }
   | { kind: 'question'; request: QuestionRequest }
+  | { kind: 'select'; request: SelectRequest }
 
 export function App(props: { harness: Harness; onExit: () => void }) {
   const harness = props.harness
@@ -51,6 +54,7 @@ export function App(props: { harness: Harness; onExit: () => void }) {
 
   let editor: TextareaRenderable | undefined
   let controller: AbortController | undefined
+  let lastEscape = 0
 
   const add = (item: ChatItem) => setItems((prev) => [...prev, item])
 
@@ -88,6 +92,9 @@ export function App(props: { harness: Harness; onExit: () => void }) {
           case 'question_request':
             setDialog({ kind: 'question', request: event.request })
             break
+          case 'select_request':
+            setDialog({ kind: 'select', request: event.request })
+            break
           case 'tasks_updated':
             setTasks(event.tasks)
             break
@@ -142,6 +149,11 @@ export function App(props: { harness: Harness; onExit: () => void }) {
     } else if (key.name === 'escape' && busy() && !dialog()) {
       key.preventDefault()
       controller?.abort()
+    } else if (key.name === 'escape' && !busy() && !dialog()) {
+      // Doble Esc (en menos de medio segundo): volver a un mensaje anterior
+      const now = Date.now()
+      if (now - lastEscape < 500) void runAgent('/rewind')
+      lastEscape = now
     } else if (key.name === 'tab' && !key.shift && suggestions().length) {
       key.preventDefault()
       editor?.setText(`/${suggestions()[0]!.name} `)
@@ -160,6 +172,10 @@ export function App(props: { harness: Harness; onExit: () => void }) {
     const d = dialog()
     return d?.kind === 'permission' ? d.request : undefined
   }
+  const selectRequest = () => {
+    const d = dialog()
+    return d?.kind === 'select' ? d.request : undefined
+  }
   const questionRequest = () => {
     const d = dialog()
     return d?.kind === 'question' ? d.request : undefined
@@ -230,6 +246,11 @@ export function App(props: { harness: Harness; onExit: () => void }) {
           <PermissionDialog request={request} onDone={() => setDialog(null)} />
         )}
       </Show>
+      <Show when={selectRequest()} keyed>
+        {(request: SelectRequest) => (
+          <SelectDialog request={request} onDone={() => setDialog(null)} />
+        )}
+      </Show>
       <Show when={questionRequest()} keyed>
         {(request: QuestionRequest) => (
           <QuestionDialog request={request} onDone={() => setDialog(null)} />
````

### `src/ui/components/select-dialog.tsx` (nuevo)

````tsx
import type { SelectRequest } from '../../core/events.ts'
import { theme } from '../theme.ts'
import { OptionList } from './option-list.tsx'

export function SelectDialog(props: {
  request: SelectRequest
  onDone: () => void
}) {
  const respond = (index: number | null) => {
    props.request.respond(index)
    props.onDone()
  }
  return (
    <box
      flexDirection="column"
      flexShrink={0}
      borderStyle="rounded"
      borderColor={theme.accent}
      padding={1}
    >
      <text fg={theme.accent}>{props.request.title} (Esc para cancelar)</text>
      <OptionList
        options={props.request.options}
        onConfirm={([index]) => respond(index ?? null)}
        onCancel={() => respond(null)}
      />
    </box>
  )
}
````

### `src/session/manager.test.ts` (nuevo)

````ts
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, rm, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigSchema } from '../core/config.ts'
import { userMessage } from '../core/types.ts'
import { Harness } from '../harness.ts'
import { MockProvider, type MockTurn } from '../providers/mock.ts'
import {
  cleanupSessions,
  deleteSession,
  exportMarkdown,
  listSessions,
} from './manager.ts'
import { SessionStore } from './store.ts'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kyubi-manager-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

function harness(script?: MockTurn[]) {
  return new Harness({
    config: ConfigSchema.parse({
      provider: 'mock',
      permissions: { mode: 'acceptEdits' },
    }),
    cwd: dir,
    provider: new MockProvider(script),
  })
}

async function say(h: Harness, text: string) {
  await Array.fromAsync(h.submit(text, new AbortController().signal))
  await h.flush()
}

test('rewind de conversación y código', async () => {
  const file = join(dir, 'a.txt')
  const h = harness([
    { toolCalls: [{ name: 'write', input: { path: 'a.txt', content: 'v1' } }] },
    { text: 'creado' },
    {
      toolCalls: [
        {
          name: 'edit',
          input: { path: 'a.txt', old_string: 'v1', new_string: 'v2' },
        },
      ],
    },
    { text: 'editado' },
    { text: 'rama nueva' },
  ])
  await say(h, 'crea a.txt')
  await say(h, 'cámbialo a v2')
  expect(await Bun.file(file).text()).toBe('v2')

  const second = h.agent.messages.find((m) =>
    m.content.some((b) => b.type === 'text' && b.text === 'cámbialo a v2'),
  )!
  const { restored } = await h.rewind(second.id, 'both')
  expect(restored).toEqual([file])
  expect(await Bun.file(file).text()).toBe('v1')
  // La conversación vuelve a antes del segundo mensaje
  expect(h.agent.messages.at(-1)!.content).toEqual([
    { type: 'text', text: 'creado' },
  ])

  // Seguimos por una rama nueva y la vieja queda guardada en el archivo
  await say(h, 'otra cosa')
  const reloaded = await SessionStore.open(h.session.path)
  const texts = reloaded
    .messages()
    .flatMap((m) =>
      m.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])),
    )
  expect(texts).toEqual(['crea a.txt', 'creado', 'otra cosa', 'rama nueva'])
  expect(JSON.stringify(reloaded.all())).toContain('cámbialo a v2')
})

test('rewind solo de código: la conversación no cambia', async () => {
  const h = harness([
    { toolCalls: [{ name: 'write', input: { path: 'b.txt', content: 'x' } }] },
    { text: 'ok' },
  ])
  await say(h, 'crea b.txt')
  const count = h.agent.messages.length
  await h.rewind(h.agent.messages[0]!.id, 'code')
  expect(await Bun.file(join(dir, 'b.txt')).exists()).toBe(false) // no existía antes
  expect(h.agent.messages).toHaveLength(count)
})

test('fork copia la conversación a una sesión nueva', async () => {
  const h = harness()
  await say(h, 'hola')
  const original = h.session.id
  h.fork()
  await say(h, 'en el fork')
  expect(h.session.id).not.toBe(original)
  expect(h.session.header.parentSessionId).toBe(original)
  expect(h.agent.messages).toHaveLength(4)
  expect((await SessionStore.find(dir, original)).messages()).toHaveLength(2)
})

test('título, listado, export y borrado', async () => {
  const h = harness()
  await say(h, 'arregla el bug del login')
  const [meta] = await listSessions(dir)
  expect(meta).toMatchObject({
    id: h.session.id,
    title: 'arregla el bug del login',
    messageCount: 2,
  })

  h.rename('Bug del login')
  await h.flush()
  expect((await listSessions(dir))[0]!.title).toBe('Bug del login')

  const markdown = exportMarkdown(h.session)
  expect(markdown).toContain('# Bug del login')
  expect(markdown).toContain('## Usuario\n\narregla el bug del login')

  await deleteSession(dir, h.session.id.slice(0, 8))
  expect(await listSessions(dir)).toEqual([])
})

test('cleanupSessions borra las sesiones antiguas', async () => {
  const old = SessionStore.create(dir)
  old.append({ type: 'message', message: userMessage('vieja') })
  await old.flush()
  const past = new Date(Date.now() - 40 * 24 * 3600_000)
  await utimes(old.path, past, past)
  const recent = SessionStore.create(dir)
  recent.append({ type: 'message', message: userMessage('nueva') })
  await recent.flush()

  expect(await cleanupSessions(dir, 30)).toBe(1)
  expect((await listSessions(dir)).map((s) => s.id)).toEqual([recent.id])
})

test('/rewind elige con select_request', async () => {
  const h = harness([{ text: 'uno' }, { text: 'dos' }])
  await say(h, 'primero')
  await say(h, 'segundo')
  for await (const ev of h.submit('/rewind', new AbortController().signal)) {
    if (ev.type === 'select_request') ev.request.respond(0) // el más reciente: "segundo"
  }
  expect(h.agent.messages.map((m) => m.role)).toEqual(['user', 'assistant'])
})
````

## Comprueba

```bash
bun test                     # 94 tests: rewind con archivos, fork, títulos, export, limpieza
bun src/cli.ts sessions
```

## Para entender (y trampas)

- Lo que haga `bash` (rm, mv, instalar paquetes...) no queda registrado y no se puede deshacer. `/rewind` lo avisa.
- Con el provider `mock` el título es el comienzo del mensaje: pedírselo al mock gastaría un turno de su guion.

---

[← Paso 17](17-sesiones.md) · [Índice](../ROADMAP.md) · [Paso 19 →](19-compaction.md)
