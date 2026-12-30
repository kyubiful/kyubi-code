[← Paso 24b](24b-menu-modales.md) · [Índice](../ROADMAP.md) · [Paso 25 →](25-claude-sdk.md)

# Paso 24c — Agentes principales

*Fase F — Orquestación (ampliación)*

**Objetivo**: elegir tú con qué agente hablas, cada uno con su prompt, modelo, tools y permisos, y decidir en quién puede delegar.

Un agente es el mismo `.md` del paso 23 con un `mode`: `subagent` (por defecto, lo lanza el modelo), `primary` (lo eliges tú) o `all`. Por ejemplo, `.kyubi/agents/arquitecto.md`:

```markdown
---
name: arquitecto
description: Diseña sin tocar el código
mode: primary
tools: [read, grep, glob, agent(explore)]
permissionMode: plan
---

Eres arquitecto de software. Propón el diseño y sus alternativas antes de nada.
```

- **Elegir**: `Tab` pasa al siguiente y `/agents` abre el modal (`Shift+Tab` sigue cambiando el modo de permisos). Al arrancar, `--agent` o `defaultAgent` en la config.
- **Qué cambia**: su cuerpo se **añade** al system prompt, y si los indica, impone `model` y `permissionMode`. Al volver a otro agente recuperas los tuyos. La conversación se conserva.
- **Límites**: `tools` filtra lo que ve el modelo, con una vista en vivo (`ToolRegistry.view`) que también cubre las tools MCP que se conecten después.
- **Delegación**: `agent(explore)` deja lanzar solo ese subagente. `agent` a secas, cualquiera.
- **Sesiones**: se guarda el agente (`meta` `agent`), así `--continue` vuelve con el mismo.
- **Lectura estricta**: una cabecera rota, una clave desconocida o una tool mal escrita es un error al cargar o al elegir el agente. Ignorarlo dejaría al agente sin su límite sin que te enteres.

## Instala

No hay dependencias nuevas en este paso.

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `src/agents/types.ts` (cambios)

````diff
@@ -1,3 +1,5 @@
+import type { PermissionMode } from '../core/permissions.ts'
+
 export type AgentDefinition = {
   name: string // "explore"
   description: string // el modelo principal decide con esto cuándo delegar
@@ -5,6 +7,9 @@ export type AgentDefinition = {
   model?: string // undefined = el mismo que el agente principal
   systemPrompt: string // el cuerpo del .md
   isolation?: 'worktree' // siempre en su propio worktree
+  // subagent (por defecto): lo lanza el modelo. primary: lo eliges tú. all: las dos cosas
+  mode?: 'subagent' | 'primary' | 'all'
+  permissionMode?: PermissionMode // modo de permisos al elegirlo como principal
   source: 'builtin' | 'user' | 'project'
 }
 
````

### `src/core/permissions.ts` (cambios)

````diff
@@ -11,7 +11,8 @@
 import { updateConfigFile, type Config } from './config.ts'
 import type { AnyTool } from './tools.ts'
 
-export type PermissionMode = 'default' | 'acceptEdits' | 'plan'
+export const permissionModes = ['default', 'acceptEdits', 'plan'] as const
+export type PermissionMode = (typeof permissionModes)[number]
 export type PermissionRule = { tool: string; pattern?: string }
 export type PermissionAnswer = 'allow_once' | 'allow_always' | 'deny'
 export type Decision = 'allow' | 'ask' | 'deny'
````

### `src/core/frontmatter.ts` (cambios)

````diff
@@ -6,6 +6,8 @@
 //   Cuerpo del archivo...
 export type Frontmatter = { data: Record<string, unknown>; body: string }
 
+class FrontmatterError extends Error {}
+
 export function parseFrontmatter(text: string): Frontmatter {
   const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
   if (!match) return { data: {}, body: text }
@@ -19,23 +21,47 @@ export function parseFrontmatter(text: string): Frontmatter {
   }
 }
 
-// Lee todos los .md de una carpeta (o los SKILL.md de sus subcarpetas)
+// Para archivos que ponen límites (agentes): una cabecera que no se entiende
+// no puede ignorarse, porque el límite desaparecería
+function parseStrict(text: string): Frontmatter {
+  const header = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
+  if (!header) {
+    if (text.trimStart().startsWith('---'))
+      throw new Error(
+        'la cabecera debe empezar en la línea 1 y cerrarse con ---',
+      )
+    return { data: {}, body: text }
+  }
+  const data = Bun.YAML.parse(header[1]!) ?? {}
+  if (typeof data !== 'object' || Array.isArray(data))
+    throw new Error('la cabecera debe ser una lista de "clave: valor"')
+  return { data: data as Record<string, unknown>, body: header[2]! }
+}
+
+// Lee todos los .md de una carpeta (o los SKILL.md de sus subcarpetas).
+// Con `strict`, un archivo que no se entiende es un error
 export async function readMarkdownDir(
   dir: string,
   pattern = '*.md',
+  { strict = false } = {},
 ): Promise<{ path: string; name: string; frontmatter: Frontmatter }[]> {
   const results = []
   try {
     for await (const file of new Bun.Glob(pattern).scan({ cwd: dir })) {
       const path = `${dir}/${file}`
       const name = file.replace(/\/SKILL\.md$/, '').replace(/\.md$/, '')
-      results.push({
-        path,
-        name,
-        frontmatter: parseFrontmatter(await Bun.file(path).text()),
-      })
+      const text = await Bun.file(path).text()
+      let frontmatter: Frontmatter
+      try {
+        frontmatter = strict ? parseStrict(text) : parseFrontmatter(text)
+      } catch (error) {
+        if (!strict) throw error
+        throw new FrontmatterError(`${path}: ${(error as Error).message}`)
+      }
+      results.push({ path, name, frontmatter })
     }
-  } catch {
+  } catch (error) {
+    if (error instanceof FrontmatterError) throw error
     // La carpeta no existe: no hay nada que cargar
   }
   return results.sort((a, b) => a.name.localeCompare(b.name))
````

### `src/core/tools.ts` (cambios)

````diff
@@ -95,6 +95,18 @@ export class ToolRegistry {
     return new ToolRegistry(this.list().filter(predicate))
   }
 
+  // Como filter, pero en vivo: ve las tools que se registren después (MCP).
+  // `map` permite cambiar alguna (p.ej. limitar los subagentes de `agent`)
+  view(
+    predicate: (tool: AnyTool) => boolean,
+    map: (tool: AnyTool) => AnyTool = (tool) => tool,
+  ): ToolRegistry {
+    const view = new ToolRegistry()
+    view.list = () => this.list().filter(predicate).map(map)
+    view.get = (name) => view.list().find((tool) => tool.name === name)
+    return view
+  }
+
   // Valida el input y ejecuta. Nunca lanza: los errores vuelven al modelo como texto,
   // para que pueda corregirse (el modelo se equivoca con los argumentos a menudo).
   async run(
@@ -102,7 +114,7 @@ export class ToolRegistry {
     input: unknown,
     ctx: ToolContext,
   ): Promise<ToolResult> {
-    const tool = this.tools.get(name)
+    const tool = this.get(name)
     if (!tool)
       return { content: `Error: la tool "${name}" no existe`, isError: true }
 
````

### `src/core/config.ts` (cambios)

````diff
@@ -12,6 +12,7 @@ import { kyubiHome, projectDir } from './paths.ts'
 export const ConfigSchema = z.object({
   provider: z.string().default('openai'),
   model: z.string().optional(),
+  defaultAgent: z.string().optional(), // agente principal al arrancar
   permissions: z
     .object({
       mode: z.enum(['default', 'acceptEdits', 'plan']).default('default'),
````

### `src/core/agent.ts` (cambios)

````diff
@@ -462,7 +462,7 @@ export class Agent implements AgentRunner {
     })
   }
 
-  private takeQueued(): string[] {
+  takeQueued(): string[] {
     const queued = this.queued
     this.queued = []
     return queued
````

### `src/agents/index.ts` (cambios)

````diff
@@ -15,6 +15,12 @@ import { join } from 'node:path'
 import { z } from 'zod'
 import { readMarkdownDir } from '../core/frontmatter.ts'
 import { kyubiHome, projectDir } from '../core/paths.ts'
+import {
+  matchesRule,
+  parseRule,
+  permissionModes,
+  type PermissionMode,
+} from '../core/permissions.ts'
 import { defineTool, type ToolContext } from '../core/tools.ts'
 import type { AgentDefinition, AgentToolInput } from './types.ts'
 
@@ -41,6 +47,20 @@ qué archivos has cambiado y cualquier cosa que deba saber.`,
   },
 ]
 
+const agentKeys = [
+  'name',
+  'description',
+  'mode',
+  'model',
+  'tools',
+  'permissionMode',
+  'isolation',
+  'color',
+]
+
+type AgentMode = NonNullable<AgentDefinition['mode']>
+const agentModes: AgentMode[] = ['subagent', 'primary', 'all']
+
 export async function loadAgents(cwd: string): Promise<AgentDefinition[]> {
   const agents = new Map(builtinAgents.map((agent) => [agent.name, agent]))
   const sources = [
@@ -48,16 +68,43 @@ export async function loadAgents(cwd: string): Promise<AgentDefinition[]> {
     { dir: join(projectDir(cwd), 'agents'), source: 'project' as const },
   ]
   for (const { dir, source } of sources) {
-    for (const file of await readMarkdownDir(dir)) {
+    for (const file of await readMarkdownDir(dir, '*.md', { strict: true })) {
       const { data, body } = file.frontmatter
       const name = String(data.name ?? file.name)
       // Un valor mal escrito no puede dejar al agente sin aislar en silencio
       if (data.isolation && data.isolation !== 'worktree')
         throw new Error(`Agente ${name}: isolation solo admite "worktree"`)
+      // Una clave mal escrita (Tools) o de otra herramienta (disallowedTools)
+      // dejaría al agente sin ese límite
+      const unknown = Object.keys(data).filter(
+        (key) => !agentKeys.includes(key),
+      )
+      if (unknown.length)
+        throw new Error(
+          `Agente ${name}: claves no admitidas: ${unknown.join(', ')}. Valen: ${agentKeys.join(', ')}`,
+        )
+      const mode = data.mode ?? 'subagent'
+      if (!agentModes.includes(mode as AgentMode))
+        throw new Error(`Agente ${name}: mode admite ${agentModes.join(', ')}`)
+      const permissionMode = data.permissionMode as PermissionMode | undefined
+      if (
+        permissionMode !== undefined &&
+        !permissionModes.includes(permissionMode)
+      )
+        throw new Error(
+          `Agente ${name}: permissionMode admite ${permissionModes.join(', ')}`,
+        )
+      if (permissionMode && mode === 'subagent')
+        throw new Error(
+          `Agente ${name}: permissionMode solo vale con mode primary o all`,
+        )
       agents.set(name, {
+        // Sin indicar, es un subagente
+        mode: data.mode as AgentMode | undefined,
+        permissionMode,
         name,
         description: String(data.description ?? ''),
-        tools: parseTools(data.tools),
+        tools: parseTools(data.tools, name),
         model: data.model ? String(data.model) : undefined,
         systemPrompt: body.trim(),
         isolation: data.isolation === 'worktree' ? 'worktree' : undefined,
@@ -68,15 +115,19 @@ export async function loadAgents(cwd: string): Promise<AgentDefinition[]> {
   return [...agents.values()]
 }
 
-// `tools` puede venir como lista YAML o como "read, grep, glob"
-function parseTools(value: unknown): string[] | undefined {
+// `tools` puede venir como lista YAML o como "read, grep, glob". Cualquier otra
+// cosa es un error: si se ignorase, el agente tendría todas las tools
+function parseTools(value: unknown, agent: string): string[] | undefined {
+  if (value === undefined) return undefined
   if (Array.isArray(value)) return value.map(String)
   if (typeof value === 'string')
     return value
-      .split(',')
+      .split(/,(?![^()]*\))/) // las comas de agent(a, b) no separan
       .map((tool) => tool.trim())
       .filter(Boolean)
-  return undefined
+  throw new Error(
+    `Agente ${agent}: tools debe ser una lista, como [read, grep]`,
+  )
 }
 
 export type RunSubagent = (
@@ -125,3 +176,49 @@ ${list}`,
     },
   })
 }
+
+// Qué deja usar la lista `tools` de un agente. "agent(explore)" limita a qué
+// subagentes puede delegar; "agent", a cualquiera
+export function agentToolRules(tools: string[]) {
+  const rules = tools.map(parseRule)
+  const delegations = rules.filter((rule) =>
+    matchesRule({ tool: rule.tool }, 'agent'),
+  )
+  return {
+    allows: (name: string) =>
+      rules.some((rule) => matchesRule({ tool: rule.tool }, name)),
+    // undefined = cualquier subagente
+    subagents: delegations.some((rule) => rule.pattern === undefined)
+      ? undefined
+      : delegations.flatMap((rule) =>
+          rule.pattern!.split(',').map((name) => name.trim()),
+        ),
+  }
+}
+
+// Solo existen a veces: con skills, con BRAVE_API_KEY, con subagentes o con el mock
+const optionalTools = ['skill', 'websearch', 'agent', 'echo']
+
+// Una tool mal escrita dejaría al agente sin ella sin avisar: mejor un error
+export function checkTools(
+  agent: AgentDefinition,
+  toolNames: string[],
+  subagentNames: string[],
+): void {
+  const invalid = (agent.tools ?? []).filter((entry) => {
+    const { tool, pattern } = parseRule(entry)
+    if (pattern !== undefined)
+      return (
+        tool !== 'agent' ||
+        !pattern.split(',').every((name) => subagentNames.includes(name.trim()))
+      )
+    // Las de MCP pueden no estar conectadas todavía
+    if (tool.startsWith('mcp__') || /^mcp.*\*/.test(tool)) return false
+    if (optionalTools.includes(tool)) return false
+    return !toolNames.some((name) => matchesRule({ tool }, name))
+  })
+  if (invalid.length)
+    throw new Error(
+      `Agente ${agent.name}: tools no válidas: ${invalid.join(', ')}. Disponibles: ${toolNames.join(', ')}; subagentes: ${subagentNames.join(', ')}`,
+    )
+}
````

### `src/session/store.ts` (cambios)

````diff
@@ -139,7 +139,15 @@ export class SessionStore {
     return forked
   }
 
-  // Título: el último `meta` de tipo title (generado o puesto con /rename)
+  // Agente principal con el que se usó la sesión (sin dato: no se ha cambiado)
+  get agent(): string | undefined {
+    const meta = this.entries.findLast(
+      (e) => e.type === 'meta' && e.key === 'agent',
+    )
+    return meta?.type === 'meta' ? String(meta.value) : undefined
+  }
+
+  // Título del último `meta` de tipo title (generado o puesto con /rename)
   get title(): string | undefined {
     const meta = this.entries.findLast(
       (e) => e.type === 'meta' && e.key === 'title',
````

### `src/harness.ts` (cambios)

````diff
@@ -1,7 +1,13 @@
 // El Harness junta todas las piezas (config, provider, tools, agente...) y es lo único
 // que usan la TUI y el modo headless. Si algo se puede hacer desde la TUI, se hace
 // llamando a un método de aquí, así que también funciona en headless.
-import { agentTool, builtinAgents, loadAgents } from './agents/index.ts'
+import {
+  agentTool,
+  agentToolRules,
+  checkTools,
+  builtinAgents,
+  loadAgents,
+} from './agents/index.ts'
 import type { AgentDefinition, AgentToolInput } from './agents/types.ts'
 import { builtinCommands } from './commands/builtin.ts'
 import { loadCustomCommands } from './commands/custom.ts'
@@ -63,18 +69,30 @@ export type HarnessOptions = {
   system?: string // system prompt (create() lo construye con buildSystemPrompt)
   interactive?: boolean // false: nadie puede responder a las preguntas de permisos
   commands?: Command[] // comandos .md del usuario y del proyecto
-  skills?: SkillMeta[] // paso 21
-  agents?: AgentDefinition[] // paso 23 (por defecto, los integrados)
-  session?: SessionStore // sesión retomada; si no, se crea una nueva
+  skills?: SkillMeta[]
+  agents?: AgentDefinition[] // subagentes por defecto, los integrados
+  session?: SessionStore // sesión retomada. Si no, se crea una nueva
+  flags?: { model: boolean; mode: boolean } // qué se ha pedido en la CLI
+  agent?: string // --agent: agente principal pedido en la CLI
 }
 
 export type CreateOptions = {
   cwd: string
   overrides?: ConfigInput // flags de la CLI
+  agent?: string // --agent
   interactive?: boolean
   resume?: string // id de sesión, o 'latest' para la más reciente (--continue)
 }
 
+// El agente principal de siempre: sin prompt ni límites añadidos
+const defaultAgent: AgentDefinition = {
+  name: 'kyubi',
+  description: 'El asistente de siempre',
+  mode: 'primary',
+  systemPrompt: '',
+  source: 'builtin',
+}
+
 export class Harness {
   readonly config: Config
   readonly cwd: string
@@ -122,6 +140,11 @@ export class Harness {
       skills,
       agents,
       session,
+      agent: opts.agent,
+      flags: {
+        model: Boolean(opts.overrides?.model || opts.overrides?.provider),
+        mode: Boolean(opts.overrides?.permissions?.mode),
+      },
     })
     await harness.connectMcp()
     await harness.sessionStart(session ? 'resume' : 'new')
@@ -209,13 +232,132 @@ export class Harness {
     }
 
     const agents = opts.agents ?? builtinAgents
-    if (agents.length) {
+    const primary = agents.filter(
+      (agent) => agent.mode === 'primary' || agent.mode === 'all',
+    )
+    // kyubi es el de siempre, salvo que definas uno con ese nombre
+    this.primaryAgents = primary.some((agent) => agent.name === 'kyubi')
+      ? primary
+      : [defaultAgent, ...primary]
+    const subagents = agents.filter((agent) => agent.mode !== 'primary')
+    this.subagents = subagents
+    if (subagents.length) {
       this.tools.register(
-        agentTool(agents, (definition, input, ctx) =>
+        agentTool(subagents, (definition, input, ctx) =>
           this.runSubagent(definition, input, ctx),
         ),
       )
     }
+
+    // --agent manda sobre el de la sesión, y este sobre defaultAgent.
+    // Un kyubi.md propio vale sin pedirlo
+    const initial =
+      opts.agent ??
+      this.session.agent ??
+      this.config.defaultAgent ??
+      (this.primaryAgents.includes(defaultAgent) ? undefined : 'kyubi')
+    if (initial !== undefined) {
+      this.switchAgent(initial)
+      // Lo pedido en la línea de comandos manda sobre el agente
+      if (opts.flags?.model) {
+        this.provider = this.baseModel!.provider
+        this.model = this.baseModel!.model
+      }
+      if (opts.flags?.mode) this.permissions.mode = this.baseMode!
+      this.agent = this.createAgent(this.agent.messages)
+    }
+  }
+
+  readonly primaryAgents: AgentDefinition[]
+  private readonly subagents: AgentDefinition[]
+  private profile?: AgentDefinition // agente principal elegido; undefined = el de siempre
+  // Modelo y modo que tenías antes de que un agente impusiera los suyos
+  private baseModel?: { provider: Provider; model: ModelInfo }
+  private baseMode?: PermissionMode
+
+  get agentName(): string {
+    return this.profile?.name ?? 'kyubi'
+  }
+
+  // Cambia el agente principal. La conversación se conserva
+  switchAgent(name: string): void {
+    this.applyAgent(name)
+    // En una sesión sin nada escrito no se anota: no se crean sesiones vacías
+    if (this.session.leafId !== null) this.recordAgent()
+  }
+
+  private applyAgent(name: string): void {
+    const next = this.primaryAgents.find((agent) => agent.name === name)
+    if (!next)
+      throw new Error(
+        `No existe el agente "${name}". Disponibles: ${this.primaryAgents.map((a) => a.name).join(', ')}`,
+      )
+    const base =
+      this.profile?.model && this.baseModel
+        ? this.baseModel
+        : { provider: this.provider, model: this.model }
+    const mode =
+      this.profile?.permissionMode && this.baseMode
+        ? this.baseMode
+        : this.permissions.mode
+    // Primero lo que puede fallar (tools o provider mal escritos): o cambia todo o nada
+    this.checkAgentTools(next)
+    const { provider, model } = next.model
+      ? this.resolveModel(next.model, base.provider)
+      : base
+
+    this.baseModel = base
+    this.baseMode = mode
+    this.profile = next === defaultAgent ? undefined : next
+    this.provider = provider
+    this.model = model
+    this.permissions.mode = next.permissionMode ?? mode
+    const queued = this.agent.takeQueued()
+    this.agent = this.createAgent(this.agent.messages)
+    for (const text of queued) this.agent.enqueue(text)
+  }
+
+  // Pasa al siguiente agente. Los que fallen se saltan y se devuelven sus errores
+  cycleAgent(): string[] {
+    const names = this.primaryAgents.map((agent) => agent.name)
+    const at = names.indexOf(this.agentName)
+    const errors: string[] = []
+    for (let step = 1; step < names.length; step++) {
+      try {
+        this.switchAgent(names[(at + step) % names.length]!)
+        break
+      } catch (error) {
+        errors.push(errorMessage(error))
+      }
+    }
+    return errors
+  }
+
+  private checkAgentTools(agent: AgentDefinition): void {
+    checkTools(
+      agent,
+      this.tools.list().map((tool) => tool.name),
+      this.subagents.map((a) => a.name),
+    )
+  }
+
+  // La sesión recuerda con qué agente se usa, también si es kyubi
+  private recordAgent(): void {
+    if (this.agentName === this.session.agent) return
+    this.session.append({ type: 'meta', key: 'agent', value: this.agentName })
+  }
+
+  // "openai/gpt-5.2" o "gpt-5.2" (en el provider `current`)
+  private resolveModel(spec: string, current: Provider) {
+    const [providerId, modelId] = spec.includes('/')
+      ? spec.split('/', 2)
+      : [current.id, spec]
+    const provider =
+      providerId === current.id ? current : createProvider(providerId!)
+    return {
+      provider,
+      model: findModel(provider, modelId || provider.models()[0]!.id),
+    }
   }
 
   // La interfaz puede mostrar modales (la TUI). Sin ellos, los comandos imprimen texto
@@ -271,8 +413,17 @@ export class Harness {
     const tools = this.tools.filter(
       (tool) =>
         !['agent', 'enter_worktree', 'exit_worktree'].includes(tool.name) &&
-        (!allowed || allowed.some((rule) => matchesRule(rule, tool.name))),
+        (!allowed || allowed.some((rule) => matchesRule(rule, tool.name))) &&
+        // Un agente en modo plan tampoco escribe cuando se delega en él
+        (definition.permissionMode !== 'plan' || tool.readOnly),
     )
+
+    // Antes de crear nada: una tool o un provider mal escritos lanzan
+    this.checkAgentTools(definition)
+    const chosen = definition.model
+      ? this.resolveModel(definition.model, this.provider)
+      : { provider: this.provider, model: this.model }
+
     // Con isolation: 'worktree' (en la llamada o en la definición), el subagente
     // trabaja en su propia copia. Si no, donde esté el agente que lo llama
     const worktree =
@@ -288,10 +439,8 @@ export class Harness {
     session.append({ type: 'meta', key: 'title', value: input.description })
 
     const agent = new Agent({
-      provider: this.provider,
-      model: definition.model
-        ? findModel(this.provider, definition.model).id
-        : this.model.id,
+      provider: chosen.provider,
+      model: chosen.model.id,
       tools,
       system: `${definition.systemPrompt}\n\n${formatEnv(gatherEnv(cwd))}`,
       cwd,
@@ -339,12 +488,31 @@ export class Harness {
     return `${answer || '(el subagente no devolvió texto)'}\n\n[subagente ${definition.name}: ${turns} turno/s, transcripción ${session.id.slice(0, 8)}]`
   }
 
+  // La tool `agent` con solo los subagentes permitidos
+  private agentToolFor(allowed: string[]) {
+    return agentTool(
+      this.subagents.filter((agent) => allowed.includes(agent.name)),
+      (definition, input, ctx) => this.runSubagent(definition, input, ctx),
+    )
+  }
+
   private createAgent(messages: Message[]): Agent {
+    const rules = this.profile?.tools && agentToolRules(this.profile.tools)
     return new Agent({
       provider: this.provider,
       model: this.model.id,
-      tools: this.tools,
-      system: this.system,
+      tools: rules
+        ? this.tools.view(
+            (tool) => rules.allows(tool.name),
+            (tool) =>
+              tool.name === 'agent' && rules.subagents
+                ? this.agentToolFor(rules.subagents)
+                : tool,
+          )
+        : this.tools,
+      system: this.profile
+        ? `${this.system}\n\n# Agente: ${this.profile.name}\n\n${this.profile.systemPrompt}`
+        : this.system,
       cwd: this.workdir,
       sessionId: this.session.id,
       permissions: this.permissions,
@@ -375,16 +543,9 @@ export class Harness {
   // "openai/gpt-5.2" cambia de provider y modelo; "gpt-5.2", solo de modelo.
   // La conversación se conserva.
   switchModel(spec: string): void {
-    const [providerId, modelId] = spec.includes('/')
-      ? spec.split('/', 2)
-      : [this.provider.id, spec]
-    if (providerId !== this.provider.id) {
-      this.provider = createProvider(providerId!)
-    }
-    this.model = findModel(
-      this.provider,
-      modelId || this.provider.models()[0]!.id,
-    )
+    const { provider, model } = this.resolveModel(spec, this.provider)
+    this.provider = provider
+    this.model = model
     this.agent = this.createAgent(this.agent.messages)
   }
 
@@ -394,7 +555,11 @@ export class Harness {
   }
 
   // Cambia a otra sesión (nueva o retomada)
-  loadSession(session: SessionStore): void {
+  loadSession(session: SessionStore, { keepAgent = false } = {}): void {
+    // Antes de cargar: si el agente de la sesión ya no vale, no se cambia nada.
+    // Sin anotar, para no escribir en la sesión que se deja
+    const saved = keepAgent ? undefined : session.agent
+    if (saved !== undefined && saved !== this.agentName) this.applyAgent(saved)
     this.worktree = undefined
     this.session = session
     this.tasks.tasks = session.tasks()
@@ -407,7 +572,9 @@ export class Harness {
     const title = this.session.title
     // Es la misma conversación: sigue en el worktree en el que estaba
     const worktree = this.worktree
-    this.loadSession(this.session.fork())
+    // El agente es el actual, no el que hubiera anotado en la rama copiada
+    this.loadSession(this.session.fork(), { keepAgent: true })
+    this.recordAgent()
     if (worktree) {
       this.worktree = worktree
       const { path, main } = worktree
@@ -417,6 +584,7 @@ export class Harness {
   }
 
   rename(title: string): void {
+    this.recordAgent() // el título puede ser lo primero que se escribe
     this.session.append({ type: 'meta', key: 'title', value: title })
   }
 
@@ -480,6 +648,7 @@ export class Harness {
       }
     }
 
+    this.recordAgent()
     yield* this.runAgent(text, signal)
 
     // Stop: un hook puede pedir que el agente siga (una vez, para evitar bucles)
@@ -626,14 +795,24 @@ export class Harness {
     const emit = (body: AgentEventBody) =>
       channel.push({ ...body, agentId: 'main' })
     let prompt: string | undefined
-    const agentBefore = this.agent
+    let shown = this.agent
+    // /clear, /resume...: si cambió el agente, la TUI se redibuja. Va antes del
+    // siguiente aviso, para que el redibujado no lo borre
+    const redraw = () => {
+      if (this.agent === shown) return
+      shown = this.agent
+      emit({ type: 'session_loaded', messages: this.agent.messages })
+    }
 
     this.commands
       .get(name)!
       .run({
         args,
         harness: this,
-        print: (text, level = 'info') => emit({ type: 'notice', level, text }),
+        print: (text, level = 'info') => {
+          redraw()
+          emit({ type: 'notice', level, text })
+        },
         prefill: (text) => emit({ type: 'prefill', text }),
         select: (title, options) => {
           if (!this.permissions.interactive) return Promise.resolve(null)
@@ -646,10 +825,7 @@ export class Harness {
         },
       })
       .then((result) => {
-        // /clear, /resume, /rewind...: si cambió el agente, la UI se redibuja
-        if (this.agent !== agentBefore) {
-          emit({ type: 'session_loaded', messages: this.agent.messages })
-        }
+        redraw()
         if (result.type === 'prompt') prompt = result.prompt
       })
       .catch((error) =>
````

### `src/commands/builtin.ts` (cambios)

````diff
@@ -100,6 +100,43 @@ export function builtinCommands(): Command[] {
         return handled
       },
     },
+    {
+      name: 'agents',
+      aliases: ['agent'],
+      description: 'Elige el agente principal (tab alterna)',
+      argsHint: '[nombre]',
+      source: 'builtin',
+      async run({ args, harness, print, select }) {
+        const agents = harness.primaryAgents
+        let name = args
+        if (!name) {
+          if (!harness.picker) {
+            print(
+              agents
+                .map(
+                  (a) =>
+                    `${a.name === harness.agentName ? '❯' : ' '} ${a.name} - ${a.description}`,
+                )
+                .join('\n'),
+            )
+            return handled
+          }
+          const index = await select(
+            'Elegir agente',
+            agents.map((a) => ({
+              label: a.name,
+              description: a.description,
+              current: a.name === harness.agentName,
+            })),
+          )
+          if (index === null) return handled
+          name = agents[index]!.name
+        }
+        harness.switchAgent(name)
+        print(`Agente: ${harness.agentName}`)
+        return handled
+      },
+    },
     {
       name: 'skills',
       description: 'Elige una skill',
````

### `src/cli.ts` (cambios)

````diff
@@ -10,6 +10,7 @@ const { values, positionals } = parseArgs({
     provider: { type: 'string' },
     model: { type: 'string', short: 'm' },
     mode: { type: 'string' },
+    agent: { type: 'string' },
     continue: { type: 'boolean', short: 'c' },
     resume: { type: 'string', short: 'r' },
     worktree: { type: 'string', short: 'w' },
@@ -29,6 +30,7 @@ if (values.help) {
       --provider <id>     Provider a usar (por defecto: el de la config, o openai)
   -m, --model <id>        Modelo a usar
       --mode <modo>       Modo de permisos: default, acceptEdits o plan
+      --agent <nombre>    Agente principal (por defecto: defaultAgent de la config)
   -c, --continue          Retoma la última sesión de este proyecto
   -r, --resume <id>       Retoma una sesión concreta (vale el comienzo del id)
   -w, --worktree <nombre> Trabaja en un git worktree aislado (.kyubi/worktrees/<nombre>)
@@ -81,6 +83,7 @@ try {
       provider: values.provider,
       model: values.model,
       mode: parseMode(values.mode),
+      agent: values.agent,
       interactive: !values['no-interactive'],
       resume,
     })
@@ -90,7 +93,16 @@ try {
     // aquí y cargando la TUI con import() dinámico, `kyubi` funciona desde cualquier carpeta.
     await import('@opentui/solid/preload')
     const { startTui } = await import('./ui/app.tsx')
-    await startTui({ resume })
+
+    await startTui({
+      resume,
+      agent: values.agent,
+      overrides: {
+        provider: values.provider,
+        model: values.model,
+        permissions: { mode: parseMode(values.mode) },
+      },
+    })
   }
 } catch (error) {
   console.error(`Error: ${error instanceof Error ? error.message : error}`)
````

### `src/headless.ts` (cambios)

````diff
@@ -14,6 +14,7 @@ export type HeadlessOptions = {
   model?: string
   mode?: PermissionMode
   interactive: boolean // false: las preguntas de permisos se deniegan solas
+  agent?: string // agente principal (--agent)
   resume?: string // id de sesión o 'latest'
 }
 
@@ -26,6 +27,7 @@ export async function runHeadless(opts: HeadlessOptions): Promise<void> {
       permissions: { mode: opts.mode },
     },
     interactive: opts.interactive,
+    agent: opts.agent,
     resume: opts.resume,
   })
   const controller = new AbortController()
````

### `src/ui/app.tsx` (cambios)

````diff
@@ -9,7 +9,7 @@ import type { PermissionRequest } from '../core/permissions.ts'
 import type { QuestionRequest } from '../core/questions.ts'
 import type { Task } from '../core/tasks.ts'
 import { formatTokens } from '../core/usage.ts'
-import { Harness } from '../harness.ts'
+import { Harness, type CreateOptions } from '../harness.ts'
 import { ChatItemView } from './components/chat-item.tsx'
 import { PermissionDialog } from './components/permission-dialog.tsx'
 import { QuestionDialog } from './components/question-dialog.tsx'
@@ -56,6 +56,14 @@ export function App(props: { harness: Harness; onExit: () => void }) {
   const [suggestions, setSuggestions] = createSignal<Command[]>([])
   const [cursor, setCursor] = createSignal(0) // fila elegida del menú de "/"
   const [model, setModel] = createSignal(currentModel())
+  const [agent, setAgent] = createSignal(harness.agentName)
+
+  // Lo que cambia al cambiar de agente o de modelo
+  function syncHeader() {
+    setAgent(harness.agentName)
+    setModel(currentModel())
+    setMode(harness.permissions.mode)
+  }
 
   let editor: TextareaRenderable | undefined
   let controller: AbortController | undefined
@@ -108,7 +116,7 @@ export function App(props: { harness: Harness; onExit: () => void }) {
             setTasks(event.tasks)
             break
           case 'session_loaded':
-            setModel(currentModel()) // /model cambia de agente
+            syncHeader() // /model y /agents redibujan
             setTasks(structuredClone(harness.tasks.tasks))
             setUsage('')
             break
@@ -195,6 +203,10 @@ export function App(props: { harness: Harness; onExit: () => void }) {
       const now = Date.now()
       if (now - lastEscape < 500) void runAgent('/rewind')
       lastEscape = now
+    } else if (key.name === 'tab' && !key.shift && !busy() && !dialog()) {
+      key.preventDefault()
+      for (const error of harness.cycleAgent()) add(notice(error, 'error'))
+      syncHeader()
     } else if (key.name === 'tab' && key.shift) {
       key.preventDefault()
       setMode(harness.cycleMode())
@@ -229,7 +241,7 @@ export function App(props: { harness: Harness; onExit: () => void }) {
   return (
     <box flexDirection="column" width="100%" height="100%" padding={1}>
       <text fg={theme.accent} flexShrink={0}>
-        kyubi · {model()} · {harness.cwd}
+        kyubi · {agent()} · {model()} · {harness.cwd}
       </text>
 
       <scrollbox flexGrow={1} stickyScroll stickyStart="bottom" marginTop={1}>
@@ -330,7 +342,8 @@ export function App(props: { harness: Harness; onExit: () => void }) {
         flexShrink={0}
       >
         <text fg={mode() === 'default' ? theme.muted : theme.warning}>
-          {modeLabel()} (shift+tab) · ctrl+o detalles · ctrl+c salir
+          {modeLabel()} (shift+tab) · tab agente · ctrl+o detalles · ctrl+c
+          salir
         </text>
         <text fg={theme.muted}>{usage()}</text>
       </box>
@@ -338,11 +351,10 @@ export function App(props: { harness: Harness; onExit: () => void }) {
   )
 }
 
-export async function startTui(opts: { resume?: string } = {}): Promise<void> {
-  const harness = await Harness.create({
-    cwd: process.cwd(),
-    resume: opts.resume,
-  })
+export async function startTui(
+  opts: Omit<CreateOptions, 'cwd'> = {},
+): Promise<void> {
+  const harness = await Harness.create({ ...opts, cwd: process.cwd() })
   let renderer: { destroy(): void } | undefined
   await render(
     () => {
````

### `src/ui/app.test.tsx` (cambios)

````diff
@@ -1,4 +1,5 @@
 import { afterEach, expect, test } from 'bun:test'
+import type { AgentDefinition } from '../agents/types.ts'
 import { testRender } from '@opentui/solid'
 import { ConfigSchema } from '../core/config.ts'
 import { Harness } from '../harness.ts'
@@ -14,12 +15,17 @@ afterEach(async () => {
   setup = undefined
 })
 
-async function start(script?: MockScript, skills?: SkillMeta[]) {
+async function start(
+  script?: MockScript,
+  skills?: SkillMeta[],
+  agents?: AgentDefinition[],
+) {
   const harness = new Harness({
     config: ConfigSchema.parse({ provider: 'mock' }),
     cwd: process.cwd(),
     provider: new MockProvider(script),
     skills,
+    agents,
   })
   setup = await testRender(() => <App harness={harness} onExit={() => {}} />, {
     width: 80,
@@ -114,6 +120,8 @@ test('el menú de / se recorre con las flechas y enter ejecuta el comando', asyn
   await send(t, 'echo: antes')
   await waitFor(t, 'La tool devolvió: antes')
   await t.mockInput.typeText('/')
+  await waitFor(t, '❯ /agents')
+  t.mockInput.pressArrow('down')
   await waitFor(t, '❯ /clear')
   t.mockInput.pressArrow('down')
   await waitFor(t, '❯ /compact')
@@ -128,11 +136,11 @@ test('el menú de / se recorre con las flechas y enter ejecuta el comando', asyn
 test('esc cierra el menú de /', async () => {
   const t = await start()
   await t.mockInput.typeText('/')
-  await waitFor(t, '❯ /clear')
+  await waitFor(t, '❯ /agents')
   t.mockInput.pressEscape()
   await Bun.sleep(80)
   await t.renderOnce()
-  expect(t.captureCharFrame()).not.toContain('❯ /clear')
+  expect(t.captureCharFrame()).not.toContain('❯ /agents')
 })
 
 test('enter en un comando con argumento obligatorio solo lo escribe', async () => {
@@ -155,7 +163,7 @@ test('/models abre un modal con buscador y cambia de provider y modelo', async (
   await t.mockInput.typeText(model.name)
   await waitFor(t, `❯ ${model.name}`)
   t.mockInput.pressEnter()
-  await waitFor(t, `kyubi · openai/${model.id}`)
+  await waitFor(t, `· openai/${model.id}`)
 })
 
 test('el modal se cierra con esc sin cambiar nada', async () => {
@@ -167,7 +175,7 @@ test('el modal se cierra con esc sin cambiar nada', async () => {
   await t.renderOnce()
   const frame = t.captureCharFrame()
   expect(frame).not.toContain('Elegir modelo')
-  expect(frame).toContain('kyubi · mock/')
+  expect(frame).toContain('· mock/')
 })
 
 test('/skills abre un modal y deja la skill escrita en la caja', async () => {
@@ -179,3 +187,32 @@ test('/skills abre un modal y deja la skill escrita en la caja', async () => {
   await t.mockInput.typeText('para el login')
   await waitFor(t, '/commit-style para el login')
 })
+
+const reviewer = {
+  name: 'revisor',
+  description: 'Revisa cambios',
+  mode: 'primary' as const,
+  permissionMode: 'plan' as const,
+  systemPrompt: 'Eres un revisor.',
+  source: 'project' as const,
+}
+
+test('tab alterna el agente principal', async () => {
+  const t = await start(undefined, undefined, [reviewer])
+  await waitFor(t, 'kyubi · kyubi · mock/mock')
+  t.mockInput.pressTab()
+  const frame = await waitFor(t, 'kyubi · revisor · mock/mock')
+  expect(frame).toContain('modo plan')
+  t.mockInput.pressTab()
+  expect(await waitFor(t, 'kyubi · kyubi · mock/mock')).toContain('modo normal')
+})
+
+test('/agents abre el modal y cambia de agente', async () => {
+  const t = await start(undefined, undefined, [reviewer])
+  await send(t, '/agents')
+  await waitFor(t, 'Elegir agente')
+  await t.mockInput.typeText('revi')
+  await waitFor(t, '❯ revisor')
+  t.mockInput.pressEnter()
+  await waitFor(t, 'kyubi · revisor · mock/mock')
+})
````

### `src/agents/primary.test.ts` (nuevo)

````ts
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigSchema } from '../core/config.ts'
import type { StreamRequest } from '../core/provider.ts'
import { Harness } from '../harness.ts'
import { MockProvider } from '../providers/mock.ts'
import { builtinAgents, loadAgents } from './index.ts'
import type { AgentDefinition } from './types.ts'

const architect: AgentDefinition = {
  name: 'arquitecto',
  description: 'Diseña antes de programar',
  mode: 'primary',
  model: 'otro-modelo',
  tools: ['read', 'glob'],
  permissionMode: 'plan',
  systemPrompt: 'Eres un arquitecto.',
  source: 'project',
}

let dir: string
let requests: StreamRequest[]
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kyubi-agents-'))
  requests = []
})
afterEach(() => rm(dir, { recursive: true, force: true }))

function harness() {
  return new Harness({
    config: ConfigSchema.parse({ provider: 'mock' }),
    cwd: dir,
    provider: new MockProvider((req) => {
      requests.push(req)
      return { text: 'vale' }
    }),
    agents: [...builtinAgents, architect],
  })
}

const run = async (h: Harness, text: string) => {
  await Array.fromAsync(h.submit(text, new AbortController().signal))
  return requests.at(-1)!
}
const names = (req: StreamRequest) => req.tools.map((tool) => tool.name)

test('el agente principal añade su prompt y cambia modelo, tools y modo', async () => {
  const h = harness()
  h.switchAgent('arquitecto')
  const req = await run(h, 'hola')
  expect(req.system).toContain('Eres un asistente de programación.')
  expect(req.system).toContain('Eres un arquitecto.')
  expect(req.model).toBe('otro-modelo')
  expect(names(req).sort()).toEqual(['glob', 'read'])
  expect(h.permissions.mode).toBe('plan')
})

test('al volver a kyubi se recuperan el modelo, el modo y la conversación', async () => {
  const h = harness()
  h.permissions.mode = 'acceptEdits'
  await run(h, 'primero')
  h.switchAgent('arquitecto')
  h.switchAgent('kyubi')
  const req = await run(h, 'segundo')
  expect(req.model).toBe('mock')
  expect(req.system).not.toContain('arquitecto')
  expect(names(req)).toContain('write')
  expect(h.permissions.mode).toBe('acceptEdits')
  expect(req.messages.length).toBeGreaterThan(1)
})

test('solo se alternan los agentes principales y no se lanzan como subagentes', async () => {
  const h = harness()
  expect(h.primaryAgents.map((a) => a.name)).toEqual(['kyubi', 'arquitecto'])
  const req = await run(h, 'hola')
  const agent = req.tools.find((tool) => tool.name === 'agent')!
  expect(agent.description).toContain('explore')
  expect(agent.description).not.toContain('arquitecto')
  h.cycleAgent()
  expect(h.agentName).toBe('arquitecto')
  h.cycleAgent()
  expect(h.agentName).toBe('kyubi')
  expect(() => h.switchAgent('explore')).toThrow('No existe el agente')
})

test('/clear mantiene el agente elegido', async () => {
  const h = harness()
  await run(h, '/agents arquitecto')
  h.clear()
  expect((await run(h, 'hola')).system).toContain('Eres un arquitecto.')
})

test('el frontmatter admite mode y permissionMode y rechaza valores raros', async () => {
  const write = (body: string) =>
    Bun.write(
      join(dir, '.kyubi/agents/a.md'),
      `---\nname: a\n${body}\n---\nx\n`,
    )
  await write('mode: primary\npermissionMode: plan')
  const a = (await loadAgents(dir)).find((agent) => agent.name === 'a')
  expect(a).toMatchObject({ mode: 'primary', permissionMode: 'plan' })
  await write('mode: primry')
  await expect(loadAgents(dir)).rejects.toThrow('mode')
  await write('mode: primary\npermissionMode: planificar')
  await expect(loadAgents(dir)).rejects.toThrow('permissionMode')
})

test('un kyubi.md propio se aplica desde el arranque', async () => {
  await Bun.write(
    join(dir, '.kyubi/agents/kyubi.md'),
    '---\nname: kyubi\nmode: primary\ntools: [read]\npermissionMode: plan\n---\nSOLO LECTURA\n',
  )
  const h = new Harness({
    config: ConfigSchema.parse({ provider: 'mock' }),
    cwd: dir,
    provider: new MockProvider((req) => {
      requests.push(req)
      return { text: 'vale' }
    }),
    agents: await loadAgents(dir),
  })
  const req = await run(h, 'hola')
  expect(names(req)).toEqual(['read'])
  expect(req.system).toContain('SOLO LECTURA')
  expect(h.permissions.mode).toBe('plan')
})

test('un provider desconocido en un subagente no deja worktrees huérfanos', async () => {
  const git = (...args: string[]) =>
    Bun.spawnSync(
      ['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
      {
        cwd: dir,
      },
    ).stdout.toString()
  git('init', '-q')
  git('commit', '-q', '--allow-empty', '-m', 'inicio')
  const input = { type: 'w', description: 'd', prompt: 'p' }
  const h = new Harness({
    config: ConfigSchema.parse({ provider: 'mock' }),
    cwd: dir,
    provider: new MockProvider([
      { toolCalls: [{ name: 'agent', input }] },
      { text: 'ok' },
    ]),
    agents: [
      {
        name: 'w',
        description: 'd',
        systemPrompt: 's',
        model: 'otro/modelo',
        isolation: 'worktree',
        source: 'project',
      },
    ],
  })
  await Array.fromAsync(h.submit('go', new AbortController().signal))
  expect(git('worktree', 'list').trim().split('\n')).toHaveLength(1)
})

test('un agente con permissionMode plan no escribe como subagente', async () => {
  const input = { type: 'planificador', description: 'd', prompt: 'p' }
  const h = new Harness({
    config: ConfigSchema.parse({ provider: 'mock' }),
    cwd: dir,
    provider: new MockProvider((req) => {
      requests.push(req)
      return requests.length === 1
        ? { toolCalls: [{ name: 'agent', input }] }
        : { text: 'vale' }
    }),
    agents: [
      { ...architect, name: 'planificador', mode: 'all', tools: undefined },
    ],
  })
  await run(h, 'hola')
  expect(names(requests[1]!)).toContain('read')
  expect(names(requests[1]!)).not.toContain('write')
  expect(names(requests[1]!)).not.toContain('bash')
})

test('cambiar de agente no pierde los mensajes en cola', async () => {
  const h = harness()
  h.enqueue('pendiente')
  h.switchAgent('arquitecto')
  const req = await run(h, 'hola')
  expect(JSON.stringify(requests)).toContain('pendiente')
  expect(req).toBeDefined()
})

test('--mode y --model mandan sobre un kyubi.md propio al arrancar', async () => {
  await Bun.write(
    join(dir, '.kyubi/agents/kyubi.md'),
    '---\nname: kyubi\nmode: primary\nmodel: del-agente\npermissionMode: acceptEdits\n---\nx\n',
  )
  const cli = join(import.meta.dir, '../cli.ts')
  const output = (...args: string[]) =>
    Bun.spawnSync([process.execPath, cli, '--provider', 'mock', ...args], {
      cwd: dir,
      env: { ...process.env, KYUBI_HOME: join(dir, '.home') },
    }).stdout.toString()
  expect(output('--mode', 'plan', '-p', '/mode')).toContain('Modo actual: plan')
  expect(output('--model', 'pedido', '-p', '/model')).toContain(
    'Modelo actual: mock/pedido',
  )
})
````

### `src/agents/primary.options.test.ts` (nuevo)

````ts
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigSchema, type ConfigInput } from '../core/config.ts'
import type { StreamRequest } from '../core/provider.ts'
import { Harness, type HarnessOptions } from '../harness.ts'
import { MockProvider, type MockTurn } from '../providers/mock.ts'
import { SessionStore } from '../session/store.ts'
import { builtinAgents } from './index.ts'
import type { AgentDefinition } from './types.ts'

const primary = (name: string, tools?: string[]): AgentDefinition => ({
  name,
  description: name,
  mode: 'primary',
  tools,
  systemPrompt: `Eres ${name}.`,
  source: 'project',
})

let dir: string
let requests: StreamRequest[]
let steps: MockTurn[]
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kyubi-options-'))
  requests = []
  steps = []
})
afterEach(() => rm(dir, { recursive: true, force: true }))

function harness(
  agents: AgentDefinition[],
  config: ConfigInput = {},
  opts: Partial<HarnessOptions> = {},
) {
  return new Harness({
    config: ConfigSchema.parse({ provider: 'mock', ...config }),
    cwd: dir,
    provider: new MockProvider((req) => {
      requests.push(req)
      return steps.shift() ?? { text: 'vale' }
    }),
    agents: [...builtinAgents, ...agents],
    ...opts,
  })
}

const run = async (h: Harness, text: string) => {
  const events = await Array.fromAsync(
    h.submit(text, new AbortController().signal),
  )
  await h.flush()
  return events
}
const delegate = (type: string): MockTurn => ({
  toolCalls: [
    { name: 'agent', input: { type, description: 'd', prompt: 'p' } },
  ],
})
const agentDescription = () =>
  requests.at(-1)!.tools.find((tool) => tool.name === 'agent')!.description

test('agent(explore) solo deja delegar en explore', async () => {
  const h = harness([primary('jefe', ['read', 'agent(explore)'])])
  h.switchAgent('jefe')
  steps = [delegate('general')]
  const events = await run(h, 'hola')
  expect(agentDescription()).toContain('- explore:')
  expect(agentDescription()).not.toContain('- general:')
  const result = events.find((e) => e.type === 'tool_end')!
  expect(result).toMatchObject({ isError: true })
  expect(JSON.stringify(result)).toContain('No existe el subagente')
})

test('varias entradas agent(...) se suman y sin paréntesis vale cualquiera', async () => {
  const h = harness([
    primary('dos', ['agent(explore)', 'agent(general)']),
    primary('todos', ['agent']),
  ])
  for (const name of ['dos', 'todos']) {
    h.switchAgent(name)
    await run(h, 'hola')
    expect(agentDescription()).toContain('- explore:')
    expect(agentDescription()).toContain('- general:')
  }
})

test('una tool o un subagente mal escrito es un error y no cambia de agente', () => {
  const h = harness([
    primary('mayusculas', ['Read', 'Grep']),
    primary('patron', ['bash(git *)']),
    primary('otro', ['agent(explorador)']),
    primary('bien', ['read', 'mcp__github__*', 'skill']),
  ])
  expect(() => h.switchAgent('mayusculas')).toThrow('Read, Grep')
  expect(() => h.switchAgent('patron')).toThrow('bash(git *)')
  expect(() => h.switchAgent('otro')).toThrow('explorador')
  expect(h.agentName).toBe('kyubi')
  h.switchAgent('bien')
  expect(h.agentName).toBe('bien')
})

test('tab se salta un agente roto y lo avisa', () => {
  const h = harness([primary('roto', ['Read']), primary('bien', ['read'])])
  const errors = h.cycleAgent()
  expect(h.agentName).toBe('bien')
  expect(errors.join()).toContain('Read')
})

test('al retomar una sesión se recupera su agente', async () => {
  const agents = [primary('jefe', ['read'])]
  const first = harness(agents)
  first.switchAgent('jefe')
  await run(first, 'hola')
  const id = first.session.id

  const again = harness(agents)
  again.loadSession(await SessionStore.find(dir, id))
  expect(again.agentName).toBe('jefe')

  const resumed = harness(
    agents,
    {},
    { session: await SessionStore.find(dir, id) },
  )
  expect(resumed.agentName).toBe('jefe')

  expect(() => harness([], {}, { session: again.session })).toThrow('jefe')
})

test('el agente al arrancar: --agent, luego la sesión, luego defaultAgent', async () => {
  const agents = [primary('jefe'), primary('otro')]
  expect(harness(agents, { defaultAgent: 'jefe' }).agentName).toBe('jefe')
  expect(
    harness(agents, { defaultAgent: 'jefe' }, { agent: 'otro' }).agentName,
  ).toBe('otro')
  expect(() => harness(agents, {}, { agent: 'nadie' })).toThrow('nadie')
})

test('/clear y /resume avisan sin que el redibujado borre el aviso', async () => {
  const h = harness([])
  const events = await run(h, '/clear')
  const types = events.map((e) => e.type)
  expect(types.indexOf('session_loaded')).toBeLessThan(types.indexOf('notice'))
})
````

### `src/agents/primary.sessions.test.ts` (nuevo)

````ts
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigSchema, type ConfigInput } from '../core/config.ts'
import { Harness, type HarnessOptions } from '../harness.ts'
import { MockProvider } from '../providers/mock.ts'
import { SessionStore } from '../session/store.ts'
import { loadAgents } from './index.ts'
import type { AgentDefinition } from './types.ts'

const primary = (name: string, tools?: string[]): AgentDefinition => ({
  name,
  description: name,
  mode: 'primary',
  tools,
  systemPrompt: name,
  source: 'project',
})
const agents = [primary('ro', ['read']), primary('dev')]

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kyubi-sessions-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

const make = (opts: Partial<HarnessOptions> = {}, config: ConfigInput = {}) =>
  new Harness({
    config: ConfigSchema.parse({ provider: 'mock', ...config }),
    cwd: dir,
    provider: new MockProvider(() => ({ text: 'ok' })),
    agents,
    ...opts,
  })
const run = async (h: Harness, text: string) => {
  await Array.fromAsync(h.submit(text, new AbortController().signal))
  await h.flush()
}
const resumed = async (id: string, config: ConfigInput = {}) =>
  make({ session: await SessionStore.find(dir, id) }, config).agentName
const secondPrompt = (h: Harness) =>
  h.session.messages().filter((m) => m.role === 'user')[1]!.id

test('/resume no cambia el agente de la sesión que se deja', async () => {
  const b = make()
  b.switchAgent('dev')
  await run(b, 'b')
  const a = make()
  a.switchAgent('ro')
  await run(a, 'a')
  const id = a.session.id
  await run(a, `/resume ${b.session.id}`)
  expect(a.agentName).toBe('dev')
  expect(await resumed(id)).toBe('ro')
})

test('/fork tras /rewind mantiene el agente actual y lo guarda', async () => {
  const h = make()
  h.switchAgent('ro')
  await run(h, 'uno')
  h.switchAgent('kyubi')
  await run(h, 'dos')
  h.switchAgent('ro')
  await h.rewind(secondPrompt(h), 'conversation')
  await run(h, '/fork')
  expect(h.agentName).toBe('ro')
  expect(await resumed(h.session.id)).toBe('ro')
})

test('el agente se guarda aunque el primer turno no termine', async () => {
  const h = make()
  h.switchAgent('ro')
  const events = h
    .submit('uno', new AbortController().signal)
    [Symbol.asyncIterator]()
  for (let i = 0; i < 3; i++) await events.next()
  await h.flush()
  expect(await resumed(h.session.id)).toBe('ro')
})

test('kyubi elegido gana a defaultAgent al retomar', async () => {
  const h = make({}, { defaultAgent: 'ro' })
  h.switchAgent('kyubi')
  await run(h, 'uno')
  expect(await resumed(h.session.id, { defaultAgent: 'ro' })).toBe('kyubi')
})

test('las tools que no siempre existen no cuentan como mal escritas', () => {
  const key = process.env.BRAVE_API_KEY
  delete process.env.BRAVE_API_KEY
  const h = make({
    agents: [primary('web', ['read', 'websearch', 'skill', 'agent', 'echo'])],
  })
  expect(() => h.switchAgent('web')).not.toThrow()
  if (key) process.env.BRAVE_API_KEY = key
})

test('un comodín que no encaja con nada es un error', () => {
  const h = make({ agents: [primary('mal', ['Read*'])] })
  expect(() => h.switchAgent('mal')).toThrow('Read*')
})

test('--agent vacío no se ignora en silencio', () => {
  expect(() => make({ agent: '' }, { defaultAgent: 'ro' })).toThrow(
    'No existe el agente',
  )
})

const reopened = async (h: Harness) => {
  await h.flush()
  return resumed(h.session.id)
}

test('/rewind al primer mensaje y cambiar de agente se guarda', async () => {
  const h = make()
  await run(h, 'uno')
  await h.rewind(h.session.messages()[0]!.id, 'conversation')
  h.switchAgent('ro')
  expect(await reopened(h)).toBe('ro')
})

test('/fork de una rama vacía guarda el agente actual', async () => {
  const h = make()
  await run(h, 'uno')
  h.switchAgent('ro')
  await h.rewind(h.session.messages()[0]!.id, 'conversation')
  await run(h, '/fork')
  expect(await reopened(h)).toBe('ro')
})

test('/rename en una sesión vacía guarda el agente', async () => {
  const h = make()
  h.switchAgent('ro')
  await run(h, '/rename plan')
  expect(await reopened(h)).toBe('ro')
})

test('una lista de tools ilegible o un límite no admitido no dan acceso a todo', async () => {
  const load = async (field: string) => {
    await Bun.write(
      join(dir, '.kyubi/agents/y.md'),
      `---\nname: y\nmode: primary\n${field}\n---\nx\n`,
    )
    return loadAgents(dir)
  }
  for (const field of [
    'tools:\n  write: false\n  bash: false',
    'tools: 1',
    'tools: false',
    'tools:',
  ])
    await expect(load(field)).rejects.toThrow('tools')
  await expect(load('disallowedTools: write')).rejects.toThrow(
    'disallowedTools',
  )
  await expect(load('permission:\n  edit: deny')).rejects.toThrow('permission')
  await expect(load('permissionMode: false')).rejects.toThrow('permissionMode')
})

test('un .md de agente que no se entiende es un error, no desaparece', async () => {
  const load = async (text: string) => {
    await Bun.write(join(dir, '.kyubi/agents/kyubi.md'), text)
    return loadAgents(dir)
  }
  const header = '---\nname: kyubi\nmode: primary\n'
  for (const text of [
    `${header}description: Solo lee: no escribe\ntools: [read]\n---\nx\n`,
    `${header}tools: *\n---\nx\n`,
    `\n${header}tools: [read]\n---\nx\n`,
    `${header}tools: [read]\n\nsin cerrar\n`,
    '---\n- tools\n---\nx\n',
  ])
    await expect(load(text)).rejects.toThrow('kyubi.md')
  await expect(load(`${header}Tools: [read]\n---\nx\n`)).rejects.toThrow(
    'Tools',
  )
})
````

## Comprueba

```bash
bun test                        # 173 tests
bun run dev                     # crea el agente de arriba, pulsa Tab y pídele que edite algo
bun src/cli.ts -p "resume el proyecto" --agent arquitecto
```

## Para entender (y trampas)

- `agent` sin paréntesis permite delegar en subagentes con **más** tools que quien delega. Si el límite importa, nombra los subagentes.
- Solo se limitan nombres de tools: `bash(git *)` en `tools` se rechaza. Para eso están las reglas `allow`/`deny` de la config.
- Un nombre `mcp__...` mal escrito se acepta y no da ninguna tool, porque el servidor puede conectarse más tarde.

---

[← Paso 24b](24b-menu-modales.md) · [Índice](../ROADMAP.md) · [Paso 25 →](25-claude-sdk.md)
