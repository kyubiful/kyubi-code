[← Paso 22](22-mcp.md) · [Índice](../ROADMAP.md) · [Paso 24 →](24-worktrees.md)

# Paso 23 — Subagentes

*Fase F — Extensibilidad*

**Objetivo**: delegar subtareas en agentes con contexto limpio.

- **Definiciones**: dos integradas (`explore`, de solo lectura, y `general`) y las tuyas en `~/.kyubi/agents/*.md` o `.kyubi/agents/*.md`, con frontmatter (`description`, `tools`, `model`) y el system prompt en el cuerpo.
- **Tool `agent({ type, description, prompt })`**: el harness crea un agente nuevo con el system prompt de la definición, un subconjunto de tools (admite comodines) y su propio `agentId`, lo ejecuta y devuelve **solo su respuesta final**. El subagente no ve la conversación: el prompt tiene que ser autosuficiente.
- **Eventos**: el subagente emite eventos con su `agentId` y el `parentAgentId` del padre, y se reenvían tal cual (`ctx.forward`). La TUI y el headless muestran sus tools sangradas bajo la tool `agent`, sin su texto.
- **Diálogos**: el subagente comparte la cola de diálogos del principal, así que aunque pregunten varios a la vez solo se abre un diálogo.
- **Paralelo**: la tool `agent` se marca de solo lectura (sus tools internas sí pasan por permisos), así que varios subagentes en el mismo turno se ejecutan a la vez.
- **Sesiones**: cada subagente guarda su transcripción en una sesión propia, marcada con `agent` en el header para que no salga en el listado.

Para evitar recursión infinita, los subagentes no reciben la tool `agent`.

## Instala

No hay dependencias nuevas en este paso.

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `src/harness.ts` (cambios)

````diff
@@ -1,6 +1,8 @@
 // El Harness junta todas las piezas (config, provider, tools, agente...) y es lo único
 // que usan la TUI y el modo headless. Si algo se puede hacer desde la TUI, se hace
 // llamando a un método de aquí, así que también funciona en headless.
+import { agentTool, builtinAgents, loadAgents } from './agents/index.ts'
+import type { AgentDefinition, AgentToolInput } from './agents/types.ts'
 import { builtinCommands } from './commands/builtin.ts'
 import { loadCustomCommands } from './commands/custom.ts'
 import { CommandRegistry, parseCommand } from './commands/index.ts'
@@ -13,12 +15,14 @@ import {
   type Config,
   type ConfigInput,
 } from './core/config.ts'
-import { buildSystemPrompt } from './core/context.ts'
+import { buildSystemPrompt, formatEnv, gatherEnv } from './core/context.ts'
+import { Mutex } from './core/mutex.ts'
+import { matchesRule, parseRule } from './core/permissions.ts'
 import type { AgentEvent, AgentEventBody } from './core/events.ts'
 import { Permissions, type PermissionMode } from './core/permissions.ts'
 import { findModel, type ModelInfo, type Provider } from './core/provider.ts'
 import { TaskStore } from './core/tasks.ts'
-import { errorMessage, ToolRegistry } from './core/tools.ts'
+import { errorMessage, ToolRegistry, type ToolContext } from './core/tools.ts'
 import { messageText, newId, type Message, type Usage } from './core/types.ts'
 import { UsageTracker } from './core/usage.ts'
 import { HookRunner } from './hooks/runner.ts'
@@ -52,6 +56,7 @@ export type HarnessOptions = {
   interactive?: boolean // false: nadie puede responder a las preguntas de permisos
   commands?: Command[] // comandos .md del usuario y del proyecto
   skills?: SkillMeta[] // paso 21
+  agents?: AgentDefinition[] // paso 23 (por defecto, los integrados)
   session?: SessionStore // sesión retomada; si no, se crea una nueva
 }
 
@@ -79,6 +84,8 @@ export class Harness {
   agent: Agent
   session: SessionStore
   private lastMessageId: string | null = null
+  // Un único diálogo a la vez, aunque pregunten varios subagentes en paralelo
+  private dialogs = new Mutex()
   private titlePending: Promise<void> | null = null
 
   // Carga la configuración y crea el harness (lo que usan la CLI y la TUI)
@@ -88,6 +95,7 @@ export class Harness {
     const system = await buildSystemPrompt(cwd)
     const commands = await loadCustomCommands(cwd)
     const skills = await loadSkills(cwd)
+    const agents = await loadAgents(cwd)
     await cleanupSessions(cwd, config.sessions.retentionDays)
     let session: SessionStore | undefined
     if (opts.resume === 'latest') {
@@ -102,6 +110,7 @@ export class Harness {
       system,
       commands,
       skills,
+      agents,
       session,
     })
     await harness.connectMcp()
@@ -180,6 +189,68 @@ export class Harness {
     this.session = opts.session ?? SessionStore.create(this.cwd)
     this.tasks.tasks = this.session.tasks()
     this.agent = this.createAgent(this.session.messages())
+
+    const agents = opts.agents ?? builtinAgents
+    if (agents.length) {
+      this.tools.register(
+        agentTool(agents, (definition, input, ctx) =>
+          this.runSubagent(definition, input, ctx),
+        ),
+      )
+    }
+  }
+
+  // Ejecuta un subagente: contexto limpio, sus propias tools y su propia sesión.
+  // Sus eventos se reenvían al agente padre (con parentAgentId) para que la UI los vea.
+  private async runSubagent(
+    definition: AgentDefinition,
+    input: AgentToolInput,
+    ctx: ToolContext,
+  ): Promise<string> {
+    // Sin la tool `agent`: así un subagente no puede lanzar otros (recursión infinita)
+    const allowed = definition.tools?.map(parseRule)
+    const tools = this.tools.filter(
+      (tool) =>
+        tool.name !== 'agent' &&
+        (!allowed || allowed.some((rule) => matchesRule(rule, tool.name))),
+    )
+    const session = SessionStore.create(this.cwd, {
+      parentSessionId: this.session.id,
+      agent: definition.name,
+    })
+    session.append({ type: 'meta', key: 'title', value: input.description })
+
+    const agent = new Agent({
+      provider: this.provider,
+      model: definition.model
+        ? findModel(this.provider, definition.model).id
+        : this.model.id,
+      tools,
+      system: `${definition.systemPrompt}\n\n${formatEnv(gatherEnv(this.cwd))}`,
+      cwd: this.cwd,
+      agentId: `${definition.name}-${newId().slice(0, 6)}`,
+      parentAgentId: ctx.agentId,
+      sessionId: session.id,
+      permissions: this.permissions,
+      hooks: this.hooks,
+      dialogs: this.dialogs,
+    })
+
+    let turns = 0
+    for await (const event of agent.run(input.prompt, ctx.signal)) {
+      ctx.forward?.(event)
+      if (event.type === 'message_added')
+        session.append({ type: 'message', message: event.message })
+      if (event.type === 'turn_start') turns = event.turn
+    }
+    await session.flush()
+
+    const last = agent.messages.findLast(
+      (message) => message.role === 'assistant',
+    )
+    const answer = last ? messageText(last).trim() : ''
+    if (ctx.signal.aborted) return `${answer}\n\n[subagente cancelado]`.trim()
+    return `${answer || '(el subagente no devolvió texto)'}\n\n[subagente ${definition.name}: ${turns} turno/s, transcripción ${session.id.slice(0, 8)}]`
   }
 
   private createAgent(messages: Message[]): Agent {
@@ -192,6 +263,7 @@ export class Harness {
       sessionId: this.session.id,
       permissions: this.permissions,
       hooks: this.hooks,
+      dialogs: this.dialogs,
       reminder: () => this.tasks.reminder(),
       maybeCompact: (messages, lastUsage, signal) =>
         this.maybeCompact(messages, lastUsage, signal),
````

### `src/headless.ts` (cambios)

````diff
@@ -33,19 +33,23 @@ export async function runHeadless(opts: HeadlessOptions): Promise<void> {
 
   let ok = true
   for await (const ev of harness.submit(opts.prompt, controller.signal)) {
+    // Los eventos de los subagentes se muestran sangrados y sin su texto
+    const sub = Boolean(ev.parentAgentId)
     switch (ev.type) {
       case 'text_delta':
-        process.stdout.write(ev.text)
+        if (!sub) process.stdout.write(ev.text)
         break
       case 'turn_end':
-        process.stdout.write('\n')
+        if (!sub) process.stdout.write('\n')
         break
       case 'tool_start':
-        console.error(`→ ${ev.name} ${JSON.stringify(ev.input)}`)
+        console.error(
+          `${sub ? '  ↳ ' : '→ '}${ev.name} ${JSON.stringify(ev.input)}`,
+        )
         break
       case 'tool_end':
         console.error(
-          `${ev.isError ? '✗' : '✓'} ${ev.name} (${ev.durationMs}ms)`,
+          `${sub ? '    ' : ''}${ev.isError ? '✗' : '✓'} ${ev.name} (${ev.durationMs}ms)`,
         )
         break
       case 'permission_request':
@@ -70,6 +74,7 @@ export async function runHeadless(opts: HeadlessOptions): Promise<void> {
         console.error(`${ev.retryable ? 'Reintentando' : 'Error'}: ${ev.error}`)
         break
       case 'done':
+        if (sub) break
         ok = ev.reason === 'completed'
         if (!ok) console.error(`(terminado: ${ev.reason})`)
         break
````

### `src/agents/index.ts` (nuevo)

````ts
// Subagentes: agentes con contexto limpio a los que el principal delega subtareas.
//
//   ~/.kyubi/agents/<nombre>.md   (globales)
//   .kyubi/agents/<nombre>.md     (del proyecto)
//
//   ---
//   name: reviewer
//   description: Revisa cambios buscando bugs. Úsalo después de cambios grandes.
//   tools: [read, grep, glob, bash]
//   model: gpt-5.1-codex-mini
//   ---
//   Eres un revisor de código...
import { join } from 'node:path'
import { z } from 'zod'
import { readMarkdownDir } from '../core/frontmatter.ts'
import { kyubiHome, projectDir } from '../core/paths.ts'
import { defineTool, type ToolContext } from '../core/tools.ts'
import type { AgentDefinition, AgentToolInput } from './types.ts'

export const builtinAgents: AgentDefinition[] = [
  {
    name: 'explore',
    description:
      'Investiga el código en modo solo lectura: busca archivos, lee y resume cómo funciona algo. Úsalo para preguntas que requieren leer muchos archivos, así no llenas tu contexto.',
    tools: ['read', 'glob', 'grep', 'webfetch'],
    systemPrompt: `Eres un subagente de investigación en modo solo lectura. Explora el código para
responder a la tarea que te han encargado. Usa varias tools en paralelo cuando puedas.
Tu respuesta final es lo ÚNICO que verá el agente que te llamó: haz un resumen completo
y concreto, con rutas de archivos (ruta:línea) y fragmentos relevantes.`,
    source: 'builtin',
  },
  {
    name: 'general',
    description:
      'Agente de propósito general con las mismas tools que tú (salvo crear subagentes). Úsalo para subtareas independientes que se puedan hacer en paralelo.',
    systemPrompt: `Eres un subagente al que otro agente ha delegado una tarea. Hazla completa.
Tu respuesta final es lo ÚNICO que verá el agente que te llamó: resume lo que has hecho,
qué archivos has cambiado y cualquier cosa que deba saber.`,
    source: 'builtin',
  },
]

export async function loadAgents(cwd: string): Promise<AgentDefinition[]> {
  const agents = new Map(builtinAgents.map((agent) => [agent.name, agent]))
  const sources = [
    { dir: join(kyubiHome(), 'agents'), source: 'user' as const },
    { dir: join(projectDir(cwd), 'agents'), source: 'project' as const },
  ]
  for (const { dir, source } of sources) {
    for (const file of await readMarkdownDir(dir)) {
      const { data, body } = file.frontmatter
      const name = String(data.name ?? file.name)
      agents.set(name, {
        name,
        description: String(data.description ?? ''),
        tools: parseTools(data.tools),
        model: data.model ? String(data.model) : undefined,
        systemPrompt: body.trim(),
        source,
      })
    }
  }
  return [...agents.values()]
}

// `tools` puede venir como lista YAML o como "read, grep, glob"
function parseTools(value: unknown): string[] | undefined {
  if (Array.isArray(value)) return value.map(String)
  if (typeof value === 'string')
    return value
      .split(',')
      .map((tool) => tool.trim())
      .filter(Boolean)
  return undefined
}

export type RunSubagent = (
  definition: AgentDefinition,
  input: AgentToolInput,
  ctx: ToolContext,
) => Promise<string>

export function agentTool(definitions: AgentDefinition[], run: RunSubagent) {
  const list = definitions
    .map((agent) => `- ${agent.name}: ${agent.description}`)
    .join('\n')
  return defineTool({
    name: 'agent',
    description: `Lanza un subagente con contexto limpio para que haga una subtarea y te devuelva un resumen.
- El subagente NO ve esta conversación: el prompt tiene que incluir todo lo que necesite saber.
- Si llamas a varios en el mismo turno, se ejecutan en paralelo.
- Su respuesta no la ve el usuario: resúmesela tú si es relevante.
Tipos disponibles:
${list}`,
    schema: z.object({
      type: z.string().describe('Tipo de subagente'),
      description: z.string().describe('Qué va a hacer, en 3-5 palabras'),
      prompt: z
        .string()
        .describe('La tarea completa, con todo el contexto necesario'),
    }),
    // El subagente no toca nada por sí mismo: sus tools pasan por los permisos.
    // Marcarla como solo lectura permite lanzar varios en paralelo.
    readOnly: true,
    permissionTarget: (input) => input.type,
    async execute(input, ctx) {
      const definition = definitions.find((agent) => agent.name === input.type)
      if (!definition) {
        throw new Error(
          `No existe el subagente "${input.type}". Tipos: ${definitions.map((a) => a.name).join(', ')}`,
        )
      }
      return run(definition, input, ctx)
    },
  })
}
````

### `src/agents/types.ts` (nuevo)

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
}
````

### `src/core/agent.ts` (cambios)

````diff
@@ -32,6 +32,7 @@ export type AgentOptions = {
   // (p.ej. el recordatorio de tareas abiertas)
   reminder?: () => string | undefined
   hooks?: HookRunner // paso 20
+  dialogs?: Mutex // los subagentes comparten el del agente principal (paso 23)
   // Antes de cada llamada al modelo: si devuelve algo, el historial se sustituye por
   // la versión compactada (paso 19). Lo decide el harness, que conoce la config.
   maybeCompact?: (
@@ -66,18 +67,22 @@ export class Agent implements AgentRunner {
   messages: Message[]
   // Mensajes que el usuario escribe mientras el agente trabaja
   private queued: string[] = []
-  // Un solo diálogo con el usuario a la vez
-  private dialogs = new Mutex()
+  // Un solo diálogo con el usuario a la vez (compartido con los subagentes)
+  private dialogs: Mutex
+  // Canal del run() en curso: los subagentes reenvían sus eventos por aquí
+  private channel: Channel<AgentEvent> | undefined
   // Uso del último turno: decide si hay que compactar
   private lastUsage: Usage | undefined
 
   constructor(private opts: AgentOptions) {
     this.id = opts.agentId ?? 'main'
     this.messages = opts.messages ?? []
+    this.dialogs = opts.dialogs ?? new Mutex()
   }
 
   run(input: string, signal: AbortSignal): AsyncIterable<AgentEvent> {
     const channel = new Channel<AgentEvent>()
+    this.channel = channel
     const emit: Emit = (event) =>
       channel.push({
         ...event,
@@ -398,6 +403,8 @@ export class Agent implements AgentRunner {
       signal,
       agentId: this.id,
       emit,
+      // Reenvía tal cual eventos de otro agente (los de un subagente)
+      forward: (event) => this.channel?.push(event),
       // Los cambios de archivos viajan como eventos: así llegan a la sesión en orden
       recordFileChange: (change) => emit({ type: 'file_changed', change }),
       ask: interactive
````

### `src/core/context.ts` (cambios)

````diff
@@ -90,7 +90,7 @@ export function gatherEnv(cwd: string): EnvInfo {
   return env
 }
 
-function formatEnv(env: EnvInfo): string {
+export function formatEnv(env: EnvInfo): string {
   const lines = [
     '# Entorno',
     '',
````

### `src/core/tools.ts` (cambios)

````diff
@@ -1,6 +1,6 @@
 // Qué es una tool, cómo se describe al modelo y cómo se ejecuta de forma segura.
 import { z } from 'zod'
-import type { AgentEventBody } from './events.ts'
+import type { AgentEvent, AgentEventBody } from './events.ts'
 import type { ToolSpec } from './provider.ts'
 import type { Question, QuestionAnswer } from './questions.ts'
 
@@ -14,6 +14,7 @@ export interface ToolContext {
   ask?: { question(questions: Question[]): Promise<QuestionAnswer[] | null> }
   // Emitir eventos propios (tasks_updated, eventos de subagentes...)
   emit?(event: AgentEventBody): void
+  forward?(event: AgentEvent): void // subagentes (paso 23)
 }
 
 export type FileChange = {
````

### `src/session/manager.ts` (cambios)

````diff
@@ -23,6 +23,7 @@ export async function listSessions(cwd: string): Promise<SessionMeta[]> {
     files.map(async (file) => {
       try {
         const store = await SessionStore.open(file.path)
+        if (store.header.agent) return null // transcripciones de subagentes
         const messages = store.messages()
         const usage = store.all().findLast((e) => e.type === 'usage')
         return {
````

### `src/session/types.ts` (archivo completo)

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
  agent?: string // si es la transcripción de un subagente, su tipo
}

// Cada línea siguiente es una entrada. `parentId` apunta a la entrada anterior,
// así que el archivo forma un árbol: la rama activa se obtiene siguiendo
// parentId desde la última entrada (eso permite el rewind y el fork del paso 18).
type EntryBase = { id: string; parentId: string | null; timestamp: string }

export type SessionEntryBody =
  | { type: 'message'; message: Message } // id de la entrada = message.id
  | { type: 'usage'; usage: Usage; model: string }
  | { type: 'tasks'; tasks: Task[] }
  | {
      type: 'compaction'
      summary: string
      summaryId: string
      firstKeptId: string | null
    } // paso 19
  | { type: 'checkpoint'; messageId: string; changes: FileChange[] } // paso 18
  | { type: 'rewind' } // paso 18: su parentId es el punto al que se vuelve
  | {
      type: 'meta'
      key: 'title' | 'provider_session' | (string & {})
      value: unknown
    }

export type SessionEntry = EntryBase & SessionEntryBody
````

### `src/ui/store.ts` (cambios)

````diff
@@ -20,6 +20,15 @@ export type ChatItem =
   | { kind: 'notice'; id: string; level: 'info' | 'error'; text: string }
 
 export function reduce(items: ChatItem[], event: AgentEvent): ChatItem[] {
+  // De los subagentes solo se muestran sus tools (anidadas bajo la tool `agent`);
+  // su texto no: lo que importa es el resumen que devuelven al terminar
+  if (
+    event.parentAgentId &&
+    event.type !== 'tool_start' &&
+    event.type !== 'tool_end'
+  ) {
+    return items
+  }
   switch (event.type) {
     case 'message_added': {
       if (event.message.role !== 'user') return items
````

### `src/ui/components/chat-item.tsx` (cambios)

````diff
@@ -82,9 +82,14 @@ function ToolView(props: {
       ? `${shown}\n… ${lines.length - max} líneas más (ctrl+o)`
       : shown
   }
+  // Las tools de los subagentes se pintan sangradas
+  const nested = () => props.item.agentId !== 'main'
   return (
-    <box flexDirection="column">
+    <box flexDirection="column" paddingLeft={nested() ? 2 : 0}>
       <box flexDirection="row">
+        <Show when={nested()}>
+          <text fg={theme.muted}>↳ </text>
+        </Show>
         <text fg={color()}>{icon()} </text>
         <text attributes={TextAttributes.BOLD}>{props.item.name} </text>
         <text fg={theme.muted}>
````

### `src/agents/agents.test.ts` (nuevo)

````ts
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigSchema } from '../core/config.ts'
import type { AgentEvent } from '../core/events.ts'
import type { StreamRequest } from '../core/provider.ts'
import { messageText } from '../core/types.ts'
import { Harness } from '../harness.ts'
import { MockProvider, type MockTurn } from '../providers/mock.ts'
import { listSessions } from '../session/manager.ts'
import { loadAgents } from './index.ts'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kyubi-agents-'))
  await Bun.write(join(dir, 'notas.md'), 'El login está en src/auth.ts')
})
afterEach(() => rm(dir, { recursive: true, force: true }))

// Guion que distingue al agente principal de los subagentes por su system prompt
function script(req: StreamRequest): MockTurn {
  const last = req.messages.at(-1)!
  const isSub = req.system.includes('subagente')
  const result = last.content.find((b) => b.type === 'tool_result')
  if (isSub) {
    if (!result)
      return { toolCalls: [{ name: 'read', input: { path: 'notas.md' } }] }
    return { text: `Resumen: ${result.content.split('\n')[1]}` }
  }
  if (!result) {
    return {
      toolCalls: [
        {
          name: 'agent',
          input: {
            type: 'explore',
            description: 'buscar login',
            prompt: '¿Dónde está el login?',
          },
        },
        {
          name: 'agent',
          input: {
            type: 'explore',
            description: 'buscar otra vez',
            prompt: '¿Dónde está el login?',
          },
        },
      ],
    }
  }
  return { text: 'El subagente lo encontró' }
}

test('el agente principal delega en subagentes y usa su resumen', async () => {
  const provider = new MockProvider(script)
  const h = new Harness({
    config: ConfigSchema.parse({ provider: 'mock' }),
    cwd: dir,
    provider,
  })
  const events: AgentEvent[] = []
  for await (const ev of h.submit(
    '¿dónde está el login?',
    new AbortController().signal,
  ))
    events.push(ev)
  await h.flush()

  // El resultado de la tool `agent` es el resumen final del subagente
  const results = h.agent.messages[2]!.content
  expect(results).toHaveLength(2)
  expect(results[0]).toMatchObject({
    type: 'tool_result',
    content: expect.stringContaining(
      'Resumen: 1\tEl login está en src/auth.ts',
    ),
  })
  expect(messageText(h.agent.messages.at(-1)!)).toBe('El subagente lo encontró')

  // Los eventos de los subagentes llegan con su agentId y el del padre
  const subTools = events.filter(
    (e) => e.type === 'tool_start' && e.parentAgentId === 'main',
  )
  expect(subTools.map((e) => e.type === 'tool_start' && e.name)).toEqual([
    'read',
    'read',
  ])

  // El subagente no tenía la tool `agent` ni las que no están en su lista
  const subRequest = provider.requests.find((r) =>
    r.system.includes('subagente'),
  )!
  expect(subRequest.tools.map((t) => t.name).sort()).toEqual([
    'glob',
    'grep',
    'read',
    'webfetch',
  ])

  // Las transcripciones de subagentes no salen en el listado de sesiones
  expect((await listSessions(dir)).map((s) => s.id)).toEqual([h.session.id])
})

test('carga subagentes definidos en .kyubi/agents', async () => {
  await Bun.write(
    join(dir, '.kyubi/agents/reviewer.md'),
    '---\ndescription: Revisa cambios\ntools: read, grep\nmodel: mini\n---\nEres un revisor.',
  )
  const reviewer = (await loadAgents(dir)).find((a) => a.name === 'reviewer')
  expect(reviewer).toEqual({
    name: 'reviewer',
    description: 'Revisa cambios',
    tools: ['read', 'grep'],
    model: 'mini',
    systemPrompt: 'Eres un revisor.',
    source: 'project',
  })
})
````

## Comprueba

```bash
bun test     # 112 tests: dos subagentes en paralelo leyendo un archivo
bun src/cli.ts -p "usa un subagente explore para averiguar cómo funciona el agent loop de este repo" --provider openai
```

---

[← Paso 22](22-mcp.md) · [Índice](../ROADMAP.md) · [Paso 24 →](24-worktrees.md)
