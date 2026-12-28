[← Paso 15](15-tui.md) · [Índice](../ROADMAP.md) · [Paso 17 →](17-sesiones.md)

# Paso 16 — Slash commands

*Fase D — Interfaz*

**Objetivo**: un sistema de comandos que los pasos siguientes irán ampliando.

- `commands/types.ts`: un `Command` recibe un `CommandContext` (sus argumentos, el harness y `print`) y devuelve `handled` o un `prompt` que se envía al agente.
- `commands/builtin.ts`: `/help`, `/clear`, `/model`, `/mode`, `/permissions`, `/config`, `/login` y `/tasks`.
- `commands/custom.ts`: comandos escritos por ti como Markdown en `~/.kyubi/commands/*.md` o `.kyubi/commands/*.md`, con frontmatter YAML (`core/frontmatter.ts`, que usa `Bun.YAML`) y `$ARGUMENTS`.

```markdown
---
description: Revisa un archivo buscando bugs
argument-hint: <archivo>
---
Revisa $ARGUMENTS con cuidado y lista los bugs que encuentres.
```

`Harness.submit` detecta `/nombre` y ejecuta el comando. La salida llega como eventos `notice` por el mismo canal que el resto, así funciona igual en la TUI y en headless (`kyubi -p "/help"`). Un comando que no existe se envía al modelo tal cual.

`/model openai/gpt-5.2` cambia de provider y modelo **conservando la conversación**: es la prueba de que el formato interno funciona. La TUI autocompleta los comandos al escribir `/` (Tab completa).

## Instala

No hay dependencias nuevas en este paso.

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `src/harness.ts` (archivo completo)

````ts
// El Harness junta todas las piezas (config, provider, tools, agente...) y es lo único
// que usan la TUI y el modo headless. Si algo se puede hacer desde la TUI, se hace
// llamando a un método de aquí, así que también funciona en headless.
import { builtinCommands } from './commands/builtin.ts'
import { loadCustomCommands } from './commands/custom.ts'
import { CommandRegistry, parseCommand } from './commands/index.ts'
import type { Command } from './commands/types.ts'
import { Agent } from './core/agent.ts'
import { Channel } from './core/channel.ts'
import {
  configPaths,
  loadConfig,
  type Config,
  type ConfigInput,
} from './core/config.ts'
import { buildSystemPrompt } from './core/context.ts'
import type { AgentEvent, AgentEventBody } from './core/events.ts'
import { Permissions, type PermissionMode } from './core/permissions.ts'
import { findModel, type ModelInfo, type Provider } from './core/provider.ts'
import { TaskStore } from './core/tasks.ts'
import { errorMessage, ToolRegistry } from './core/tools.ts'
import { newId, type Message } from './core/types.ts'
import { UsageTracker } from './core/usage.ts'
import { createProvider } from './providers/index.ts'
import { echoTool } from './tools/echo.ts'
import { builtinTools } from './tools/index.ts'
import { questionTool } from './tools/question.ts'
import { taskTools } from './tools/tasks.ts'
import { webTools } from './tools/web.ts'

export type HarnessOptions = {
  config: Config
  cwd: string
  provider?: Provider // para tests: si no se pasa, se crea con config.provider
  system?: string // system prompt (create() lo construye con buildSystemPrompt)
  interactive?: boolean // false: nadie puede responder a las preguntas de permisos
  commands?: Command[] // comandos .md del usuario y del proyecto
}

export class Harness {
  readonly config: Config
  readonly cwd: string
  readonly system: string
  readonly tools: ToolRegistry
  readonly permissions: Permissions
  readonly commands: CommandRegistry
  readonly usage = new UsageTracker()
  readonly tasks = new TaskStore()
  readonly sessionId = newId()
  // Cambian con /model y /clear
  provider: Provider
  model: ModelInfo
  agent: Agent

  // Carga la configuración y crea el harness (lo que usan la CLI y la TUI)
  static async create(
    cwd: string,
    overrides: ConfigInput = {},
    interactive = true,
  ): Promise<Harness> {
    const config = await loadConfig(cwd, overrides)
    const system = await buildSystemPrompt(cwd)
    const commands = await loadCustomCommands(cwd)
    return new Harness({ config, cwd, interactive, system, commands })
  }

  constructor(opts: HarnessOptions) {
    this.config = opts.config
    this.cwd = opts.cwd
    this.system = opts.system ?? 'Eres un asistente de programación.'
    this.provider = opts.provider ?? createProvider(this.config.provider)
    this.model = findModel(
      this.provider,
      this.config.model ?? this.provider.models()[0]!.id,
    )
    // Las variables de `env` de la config llegan así a los comandos de bash
    Object.assign(process.env, this.config.env)

    this.tools = new ToolRegistry([
      ...builtinTools(),
      ...webTools(),
      questionTool,
      ...taskTools(this.tasks),
      // echo solo hace falta para el guion por defecto del mock
      ...(this.provider.id === 'mock' ? [echoTool] : []),
    ])
    this.permissions = new Permissions(
      this.config.permissions,
      configPaths(this.cwd).local,
      opts.interactive ?? true,
    )
    this.commands = new CommandRegistry([
      ...builtinCommands(),
      ...(opts.commands ?? []),
    ])
    this.agent = this.createAgent([])
  }

  private createAgent(messages: Message[]): Agent {
    return new Agent({
      provider: this.provider,
      model: this.model.id,
      tools: this.tools,
      system: this.system,
      cwd: this.cwd,
      sessionId: this.sessionId,
      permissions: this.permissions,
      reminder: () => this.tasks.reminder(),
      messages,
    })
  }

  // Mensaje escrito mientras el agente trabaja: se entrega al final del turno
  enqueue(text: string): void {
    this.agent.enqueue(text)
  }

  // default → acceptEdits → plan → default (shift+tab en la TUI)
  cycleMode(): PermissionMode {
    const modes: PermissionMode[] = ['default', 'acceptEdits', 'plan']
    const next =
      modes[(modes.indexOf(this.permissions.mode) + 1) % modes.length]!
    this.permissions.mode = next
    return next
  }

  // "openai/gpt-5.2" cambia de provider y modelo; "gpt-5.2", solo de modelo.
  // La conversación se conserva.
  switchModel(spec: string): void {
    const [providerId, modelId] = spec.includes('/')
      ? spec.split('/', 2)
      : [this.provider.id, spec]
    if (providerId !== this.provider.id) {
      this.provider = createProvider(providerId!)
    }
    this.model = findModel(
      this.provider,
      modelId || this.provider.models()[0]!.id,
    )
    this.agent = this.createAgent(this.agent.messages)
  }

  // Conversación nueva
  clear(): void {
    this.agent = this.createAgent([])
    this.usage.reset()
    this.tasks.tasks = []
  }

  // Lo que pasa cuando el usuario envía un mensaje (o un /comando)
  async *submit(text: string, signal: AbortSignal): AsyncIterable<AgentEvent> {
    const command = parseCommand(text)
    if (command && this.commands.get(command.name)) {
      const prompt = yield* this.runCommand(command.name, command.args)
      if (prompt === undefined) return
      text = prompt
    }
    for await (const event of this.agent.run(text, signal)) {
      if (event.type === 'usage') this.usage.add(event.usage)
      yield event
    }
  }

  // Ejecuta un comando; su salida llega como eventos `notice`.
  // Devuelve el prompt a enviar al agente si el comando lo pide.
  private async *runCommand(
    name: string,
    args: string,
  ): AsyncGenerator<AgentEvent, string | undefined> {
    const channel = new Channel<AgentEvent>()
    const emit = (body: AgentEventBody) =>
      channel.push({ ...body, agentId: 'main' })
    let prompt: string | undefined

    this.commands
      .get(name)!
      .run({
        args,
        harness: this,
        print: (text, level = 'info') => emit({ type: 'notice', level, text }),
      })
      .then((result) => {
        if (name === 'clear') emit({ type: 'cleared' })
        if (result.type === 'prompt') prompt = result.prompt
      })
      .catch((error) =>
        emit({ type: 'notice', level: 'error', text: errorMessage(error) }),
      )
      .finally(() => channel.close())

    yield* channel
    return prompt
  }
}
````

### `src/headless.ts` (cambios)

````diff
@@ -56,6 +56,10 @@ export async function runHeadless(opts: HeadlessOptions): Promise<void> {
           `Tareas: ${ev.tasks.map((t) => `${t.id}:${t.status}`).join(' ')}`,
         )
         break
+      case 'notice':
+        if (ev.level === 'error') console.error(ev.text)
+        else console.log(ev.text)
+        break
       case 'error':
         console.error(`${ev.retryable ? 'Reintentando' : 'Error'}: ${ev.error}`)
         break
````

### `src/commands/builtin.ts` (nuevo)

````ts
// Comandos que vienen con kyubi. Los pasos siguientes añaden más.
import { configPaths } from '../core/config.ts'
import type { PermissionMode } from '../core/permissions.ts'
import { providerIds } from '../providers/index.ts'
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

### `src/commands/custom.ts` (nuevo)

````ts
// Comandos escritos por el usuario como Markdown:
//   ~/.kyubi/commands/review.md   (globales)
//   .kyubi/commands/review.md     (del proyecto)
//
//   ---
//   description: Revisa los cambios pendientes
//   argument-hint: [archivo]
//   ---
//   Revisa los cambios de git en $ARGUMENTS buscando bugs...
import { join } from 'node:path'
import { readMarkdownDir } from '../core/frontmatter.ts'
import { kyubiHome, projectDir } from '../core/paths.ts'
import type { Command } from './types.ts'

export async function loadCustomCommands(cwd: string): Promise<Command[]> {
  const sources = [
    { dir: join(kyubiHome(), 'commands'), source: 'user' as const },
    { dir: join(projectDir(cwd), 'commands'), source: 'project' as const },
  ]
  const commands: Command[] = []
  for (const { dir, source } of sources) {
    for (const file of await readMarkdownDir(dir)) {
      const { data, body } = file.frontmatter
      commands.push({
        name: file.name,
        description: String(data.description ?? `Comando de ${file.path}`),
        argsHint: data['argument-hint']
          ? String(data['argument-hint'])
          : undefined,
        source,
        async run({ args }) {
          const prompt = body.includes('$ARGUMENTS')
            ? body.replaceAll('$ARGUMENTS', args)
            : args
              ? `${body.trim()}\n\n${args}`
              : body
          return { type: 'prompt', prompt: prompt.trim() }
        },
      })
    }
  }
  return commands
}
````

### `src/commands/index.ts` (nuevo)

````ts
// Registro de comandos. Si dos comandos se llaman igual, gana el último registrado
// (así un comando del proyecto puede sustituir a uno global o integrado).
import type { Command } from './types.ts'

export class CommandRegistry {
  private commands = new Map<string, Command>()

  constructor(commands: Command[] = []) {
    for (const command of commands) this.register(command)
  }

  register(command: Command): void {
    this.commands.set(command.name, command)
  }

  get(name: string): Command | undefined {
    return this.commands.get(name)
  }

  list(): Command[] {
    return [...this.commands.values()].sort((a, b) =>
      a.name.localeCompare(b.name),
    )
  }

  // Comandos que empiezan por lo que el usuario lleva escrito (para autocompletar)
  complete(prefix: string): Command[] {
    return this.list().filter((command) => command.name.startsWith(prefix))
  }
}

// "/model openai/gpt-5" → { name: 'model', args: 'openai/gpt-5' }
export function parseCommand(
  text: string,
): { name: string; args: string } | null {
  const match = /^\/(\S+)\s*([\s\S]*)$/.exec(text.trim())
  return match ? { name: match[1]!, args: match[2]!.trim() } : null
}
````

### `src/commands/types.ts` (nuevo)

````ts
import type { Harness } from '../harness.ts'

export type CommandContext = {
  args: string // lo que va después de "/nombre "
  harness: Harness
  print(text: string, level?: 'info' | 'error'): void // la TUI y el headless lo pintan distinto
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
  | { type: 'cleared' } // /clear: la UI empieza de cero

// parentAgentId lo usan los subagentes (paso 23)
type EventBase = { agentId: string; parentAgentId?: string }

export type AgentEvent = EventBase & AgentEventBody
````

### `src/core/frontmatter.ts` (nuevo)

````ts
// Archivos Markdown con cabecera YAML (comandos, skills, agentes):
//
//   ---
//   description: Revisa el código
//   ---
//   Cuerpo del archivo...
export type Frontmatter = { data: Record<string, unknown>; body: string }

export function parseFrontmatter(text: string): Frontmatter {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  if (!match) return { data: {}, body: text }
  const data = Bun.YAML.parse(match[1]!)
  return {
    data:
      typeof data === 'object' && data !== null
        ? (data as Record<string, unknown>)
        : {},
    body: match[2]!,
  }
}

// Lee todos los .md de una carpeta (o los SKILL.md de sus subcarpetas)
export async function readMarkdownDir(
  dir: string,
  pattern = '*.md',
): Promise<{ path: string; name: string; frontmatter: Frontmatter }[]> {
  const results = []
  try {
    for await (const file of new Bun.Glob(pattern).scan({ cwd: dir })) {
      const path = `${dir}/${file}`
      const name = file.replace(/\/SKILL\.md$/, '').replace(/\.md$/, '')
      results.push({
        path,
        name,
        frontmatter: parseFrontmatter(await Bun.file(path).text()),
      })
    }
  } catch {
    // La carpeta no existe: no hay nada que cargar
  }
  return results.sort((a, b) => a.name.localeCompare(b.name))
}
````

### `src/providers/index.ts` (archivo completo)

````ts
// Registro de providers: el resto del código pide un provider por su id.
import type { Provider } from '../core/provider.ts'
import { MockProvider } from './mock.ts'
import { OpenAIProvider } from './openai/index.ts'

export const providerIds = ['mock', 'openai'] as const

export function createProvider(id: string): Provider {
  switch (id) {
    case 'mock':
      return new MockProvider(undefined, 20)
    case 'openai':
      return new OpenAIProvider()
    default:
      throw new Error(
        `Provider desconocido: ${id}. Disponibles: ${providerIds.join(', ')}`,
      )
  }
}

// Login/logout por provider (`kyubi login openai`)
export async function loginProvider(
  id: string,
  print: (text: string) => void = console.log,
): Promise<void> {
  switch (id) {
    case 'openai': {
      const { login } = await import('./openai/auth.ts')
      return login(print)
    }
    default:
      throw new Error(`El provider "${id}" no tiene login`)
  }
}
````

### `src/ui/app.tsx` (cambios)

````diff
@@ -3,6 +3,7 @@
 import { SyntaxStyle, type TextareaRenderable } from '@opentui/core'
 import { render, useKeyboard, useRenderer } from '@opentui/solid'
 import { createSignal, For, Index, Show } from 'solid-js'
+import type { Command } from '../commands/types.ts'
 import type { PermissionRequest } from '../core/permissions.ts'
 import type { QuestionRequest } from '../core/questions.ts'
 import type { Task } from '../core/tasks.ts'
@@ -41,6 +42,7 @@ export function App(props: { harness: Harness; onExit: () => void }) {
   const [mode, setMode] = createSignal(harness.permissions.mode)
   const [expanded, setExpanded] = createSignal(false)
   const [usage, setUsage] = createSignal('')
+  const [suggestions, setSuggestions] = createSignal<Command[]>([])
 
   let editor: TextareaRenderable | undefined
   let controller: AbortController | undefined
@@ -51,6 +53,14 @@ export function App(props: { harness: Harness; onExit: () => void }) {
     const text = editor?.plainText.trim()
     if (!text) return
     editor?.setText('')
+    if (busy() && text.startsWith('/')) {
+      add(
+        notice(
+          'Espera a que termine el turno para usar comandos (o pulsa Esc)',
+        ),
+      )
+      return
+    }
     if (busy()) {
       // El agente está trabajando: el mensaje se le entrega al final del turno
       harness.enqueue(text)
@@ -76,6 +86,10 @@ export function App(props: { harness: Harness; onExit: () => void }) {
           case 'tasks_updated':
             setTasks(event.tasks)
             break
+          case 'cleared':
+            setTasks([])
+            setUsage('')
+            break
           case 'usage':
             updateUsage()
             break
@@ -106,6 +120,14 @@ export function App(props: { harness: Harness; onExit: () => void }) {
     )
   }
 
+  // Autocompletado: mientras se escribe "/nom", se sugieren los comandos que encajan
+  function updateSuggestions(text: string) {
+    const match = /^\/(\S*)$/.exec(text)
+    setSuggestions(
+      match ? harness.commands.complete(match[1]!).slice(0, 6) : [],
+    )
+  }
+
   useKeyboard((key) => {
     if (key.ctrl && key.name === 'c') {
       key.preventDefault()
@@ -115,6 +137,11 @@ export function App(props: { harness: Harness; onExit: () => void }) {
     } else if (key.name === 'escape' && busy() && !dialog()) {
       key.preventDefault()
       controller?.abort()
+    } else if (key.name === 'tab' && !key.shift && suggestions().length) {
+      key.preventDefault()
+      editor?.setText(`/${suggestions()[0]!.name} `)
+      editor?.gotoBufferEnd()
+      setSuggestions([])
     } else if (key.name === 'tab' && key.shift) {
       key.preventDefault()
       setMode(harness.cycleMode())
@@ -226,9 +253,20 @@ export function App(props: { harness: Harness; onExit: () => void }) {
             { name: 'return', action: 'submit' },
           ]}
           onSubmit={submit}
+          onContentChange={() => updateSuggestions(editor?.plainText ?? '')}
         />
       </box>
 
+      <For each={suggestions()}>
+        {(command) => (
+          <text fg={theme.muted} flexShrink={0}>
+            {'  '}/{command.name}
+            {command.argsHint ? ` ${command.argsHint}` : ''} —{' '}
+            {command.description}
+          </text>
+        )}
+      </For>
+
       <box
         flexDirection="row"
         justifyContent="space-between"
````

### `src/ui/store.ts` (cambios)

````diff
@@ -91,6 +91,10 @@ export function reduce(items: ChatItem[], event: AgentEvent): ChatItem[] {
           text: event.retryable ? `Reintentando: ${event.error}` : event.error,
         },
       ]
+    case 'notice':
+      return [...items, notice(event.text, event.level)]
+    case 'cleared':
+      return []
     case 'done':
       if (event.reason === 'aborted') return [...items, notice('Cancelado')]
       if (event.reason === 'max_turns') {
````

### `src/providers/openai/auth.ts` (cambios)

````diff
@@ -29,7 +29,9 @@ type TokenResponse = {
   expires_in?: number
 }
 
-export async function login(): Promise<void> {
+export async function login(
+  print: (text: string) => void = console.log,
+): Promise<void> {
   const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)))
   const challenge = base64url(
     new Uint8Array(
@@ -80,7 +82,7 @@ export async function login(): Promise<void> {
     fetch: () => new Response('Not found', { status: 404 }),
   })
 
-  console.log(`Abre esta URL para iniciar sesión:\n\n${url}\n`)
+  print(`Abre esta URL para iniciar sesión:\n\n${url}\n`)
   openBrowser(url.toString())
 
   const timeout = setTimeout(
````

### `src/commands/commands.test.ts` (nuevo)

````ts
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigSchema } from '../core/config.ts'
import type { AgentEvent } from '../core/events.ts'
import { parseFrontmatter } from '../core/frontmatter.ts'
import { Harness } from '../harness.ts'
import { MockProvider } from '../providers/mock.ts'
import { loadCustomCommands } from './custom.ts'
import { parseCommand } from './index.ts'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kyubi-commands-'))
  process.env.KYUBI_HOME = join(dir, 'home')
})
afterEach(async () => {
  delete process.env.KYUBI_HOME
  await rm(dir, { recursive: true, force: true })
})

function harness(
  commands = [] as Awaited<ReturnType<typeof loadCustomCommands>>,
) {
  return new Harness({
    config: ConfigSchema.parse({ provider: 'mock' }),
    cwd: dir,
    provider: new MockProvider(),
    commands,
  })
}

async function submit(h: Harness, text: string): Promise<AgentEvent[]> {
  return Array.fromAsync(h.submit(text, new AbortController().signal))
}

const notices = (events: AgentEvent[]) =>
  events.flatMap((e) => (e.type === 'notice' ? [e.text] : []))

test('parseCommand y parseFrontmatter', () => {
  expect(parseCommand('/model openai/gpt-5')).toEqual({
    name: 'model',
    args: 'openai/gpt-5',
  })
  expect(parseCommand('hola')).toBeNull()
  expect(parseFrontmatter('---\ndescription: hola\n---\ncuerpo')).toEqual({
    data: { description: 'hola' },
    body: 'cuerpo',
  })
  expect(parseFrontmatter('sin cabecera')).toEqual({
    data: {},
    body: 'sin cabecera',
  })
})

test('/help lista los comandos', async () => {
  const text = notices(await submit(harness(), '/help')).join('\n')
  expect(text).toContain('/clear')
  expect(text).toContain('/model [provider/modelo]')
})

test('/clear borra la conversación', async () => {
  const h = harness()
  await submit(h, 'hola')
  expect(h.agent.messages).toHaveLength(2)
  const events = await submit(h, '/clear')
  expect(h.agent.messages).toHaveLength(0)
  expect(events.some((e) => e.type === 'cleared')).toBe(true)
})

test('/model cambia de modelo conservando la conversación', async () => {
  const h = harness()
  await submit(h, 'hola')
  await submit(h, '/model otro-modelo')
  expect(h.model.id).toBe('otro-modelo')
  expect(h.agent.messages).toHaveLength(2)
})

test('un comando desconocido se envía al modelo tal cual', async () => {
  const events = await submit(harness(), '/noexiste')
  expect(events.some((e) => e.type === 'text_delta')).toBe(true)
})

test('los comandos .md se convierten en un prompt con $ARGUMENTS', async () => {
  await Bun.write(
    join(dir, '.kyubi/commands/review.md'),
    '---\ndescription: Revisa un archivo\nargument-hint: <archivo>\n---\nRevisa $ARGUMENTS con cuidado.',
  )
  await Bun.write(join(dir, 'home/commands/hola.md'), 'Saluda')
  const commands = await loadCustomCommands(dir)
  expect(commands.map((c) => [c.name, c.source])).toEqual([
    ['hola', 'user'],
    ['review', 'project'],
  ])
  const h = harness(commands)
  await submit(h, '/review src/a.ts')
  expect(h.agent.messages[0]!.content[0]).toEqual({
    type: 'text',
    text: 'Revisa src/a.ts con cuidado.',
  })
})
````

### `src/ui/app.test.tsx` (cambios)

````diff
@@ -86,3 +86,12 @@ test('shift+tab cambia el modo de permisos', async () => {
   t.mockInput.pressTab({ shift: true })
   expect(await waitFor(t, 'aceptar ediciones')).toContain('aceptar ediciones')
 })
+
+test('autocompleta comandos con tab', async () => {
+  const t = await start()
+  await t.mockInput.typeText('/hel')
+  await waitFor(t, '/help — Lista los comandos')
+  t.mockInput.pressTab()
+  t.mockInput.pressEnter()
+  await waitFor(t, '/clear — Empieza una conversación nueva')
+})
````

## Comprueba

```bash
bun test                                   # 83 tests
bun src/cli.ts -p "/help" --provider mock
```

---

[← Paso 15](15-tui.md) · [Índice](../ROADMAP.md) · [Paso 17 →](17-sesiones.md)
