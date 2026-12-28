[← Paso 9](09-config.md) · [Índice](../ROADMAP.md) · [Paso 11 →](11-paralelo.md)

# Paso 10 — Permisos

*Fase C — Agente útil*

**Objetivo**: que el agente no haga `rm -rf` sin preguntar.

Reglas en la config, por tool y patrón (el `*` encaja con cualquier texto):

```json
{ "permissions": { "allow": ["bash(git status)", "bash(git log *)"], "deny": ["bash(rm -rf *)"], "ask": ["read(.env)"] } }
```

Orden de evaluación en `Permissions.evaluate`:

1. `deny` → se bloquea siempre.
2. Modo `plan` → se bloquea todo lo que no sea de solo lectura.
3. `ask` → se pregunta aunque otra regla lo permita.
4. `allow` → se permite.
5. Por defecto, solo lectura se permite y el resto se pregunta. En modo `acceptEdits`, `write` y `edit` también se permiten.

**Cómo se pregunta**: el loop crea una promesa con `Promise.withResolvers()`, emite un evento `permission_request` que lleva dentro la función `respond` y espera con `await`. Quien consuma los eventos (la TUI, el modo headless o un test) llama a `respond('allow_once' | 'allow_always' | 'deny')`. Que un evento lleve una función es perfectamente válido, y es el patrón que reutilizarán las preguntas (paso 13) y los selectores (paso 18).

"Permitir siempre" añade la regla en memoria y la guarda en `.kyubi/config.local.json`. Una denegación vuelve al modelo como `tool_result` con un texto que le explica qué hacer.

## Instala

No hay dependencias nuevas en este paso.

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `src/cli.ts` (cambios)

````diff
@@ -1,6 +1,7 @@
 #!/usr/bin/env bun
 // Entrypoint de kyubi: TUI por defecto, headless con -p.
 import { parseArgs } from 'node:util'
+import type { PermissionMode } from './core/permissions.ts'
 
 const { values, positionals } = parseArgs({
   args: Bun.argv.slice(2),
@@ -8,6 +9,8 @@ const { values, positionals } = parseArgs({
     print: { type: 'string', short: 'p' },
     provider: { type: 'string' },
     model: { type: 'string', short: 'm' },
+    mode: { type: 'string' },
+    'no-interactive': { type: 'boolean' },
     help: { type: 'boolean', short: 'h' },
   },
   allowPositionals: true,
@@ -21,6 +24,8 @@ if (values.help) {
   -p, --print <prompt>    Modo headless: ejecuta el prompt e imprime la respuesta
       --provider <id>     Provider a usar (por defecto: el de la config, o openai)
   -m, --model <id>        Modelo a usar
+      --mode <modo>       Modo de permisos: default, acceptEdits o plan
+      --no-interactive    No preguntar permisos (lo que haya que preguntar se deniega)
   -h, --help              Muestra esta ayuda`)
   process.exit(0)
 }
@@ -47,6 +52,8 @@ try {
       prompt: values.print,
       provider: values.provider,
       model: values.model,
+      mode: parseMode(values.mode),
+      interactive: !values['no-interactive'],
     })
   } else {
     // La TUI usa JSX de Solid, que necesita un plugin de Bun. bunfig.toml lo carga con
@@ -60,3 +67,10 @@ try {
   console.error(`Error: ${error instanceof Error ? error.message : error}`)
   process.exit(1)
 }
+
+function parseMode(mode: string | undefined): PermissionMode | undefined {
+  if (mode === undefined) return undefined
+  if (mode === 'default' || mode === 'acceptEdits' || mode === 'plan')
+    return mode
+  throw new Error(`Modo desconocido: ${mode}. Usa default, acceptEdits o plan`)
+}
````

### `src/harness.ts` (cambios)

````diff
@@ -2,8 +2,14 @@
 // que usan la TUI y el modo headless. Si algo se puede hacer desde la TUI, se hace
 // llamando a un método de aquí, así que también funciona en headless.
 import { Agent } from './core/agent.ts'
-import { loadConfig, type Config, type ConfigInput } from './core/config.ts'
+import {
+  configPaths,
+  loadConfig,
+  type Config,
+  type ConfigInput,
+} from './core/config.ts'
 import type { AgentEvent } from './core/events.ts'
+import { Permissions } from './core/permissions.ts'
 import { findModel, type ModelInfo, type Provider } from './core/provider.ts'
 import { ToolRegistry } from './core/tools.ts'
 import { newId } from './core/types.ts'
@@ -16,6 +22,7 @@ export type HarnessOptions = {
   config: Config
   cwd: string
   provider?: Provider // para tests: si no se pasa, se crea con config.provider
+  interactive?: boolean // false: nadie puede responder a las preguntas de permisos
 }
 
 export class Harness {
@@ -24,6 +31,7 @@ export class Harness {
   readonly model: ModelInfo
   readonly cwd: string
   readonly tools: ToolRegistry
+  readonly permissions: Permissions
   readonly agent: Agent
   readonly usage = new UsageTracker()
   readonly sessionId = newId()
@@ -32,8 +40,10 @@ export class Harness {
   static async create(
     cwd: string,
     overrides: ConfigInput = {},
+    interactive = true,
   ): Promise<Harness> {
-    return new Harness({ config: await loadConfig(cwd, overrides), cwd })
+    const config = await loadConfig(cwd, overrides)
+    return new Harness({ config, cwd, interactive })
   }
 
   constructor(opts: HarnessOptions) {
@@ -53,6 +63,11 @@ export class Harness {
         ? [...builtinTools(), echoTool]
         : builtinTools(),
     )
+    this.permissions = new Permissions(
+      this.config.permissions,
+      configPaths(this.cwd).local,
+      opts.interactive ?? true,
+    )
     this.agent = new Agent({
       provider: this.provider,
       model: this.model.id,
@@ -60,6 +75,7 @@ export class Harness {
       system: 'Eres un asistente de programación.',
       cwd: this.cwd,
       sessionId: this.sessionId,
+      permissions: this.permissions,
     })
   }
 
````

### `src/headless.ts` (archivo completo)

````ts
// Modo headless: `kyubi -p "prompt"`. Sin TUI.
// La respuesta va a stdout y el resto (tools, errores) a stderr, así puedes
// redirigir la respuesta a un archivo sin mezclarla con el progreso.
import { createInterface } from 'node:readline/promises'
import type { PermissionMode, PermissionRequest } from './core/permissions.ts'
import { formatTokens } from './core/usage.ts'
import { Harness } from './harness.ts'

export type HeadlessOptions = {
  prompt: string
  provider?: string
  model?: string
  mode?: PermissionMode
  interactive: boolean // false: las preguntas de permisos se deniegan solas
}

export async function runHeadless(opts: HeadlessOptions): Promise<void> {
  const harness = await Harness.create(
    process.cwd(),
    {
      provider: opts.provider,
      model: opts.model,
      permissions: { mode: opts.mode },
    },
    opts.interactive,
  )
  const controller = new AbortController()
  process.once('SIGINT', () => controller.abort())

  let ok = true
  for await (const ev of harness.submit(opts.prompt, controller.signal)) {
    switch (ev.type) {
      case 'text_delta':
        process.stdout.write(ev.text)
        break
      case 'turn_end':
        process.stdout.write('\n')
        break
      case 'tool_start':
        console.error(`→ ${ev.name} ${JSON.stringify(ev.input)}`)
        break
      case 'tool_end':
        console.error(
          `${ev.isError ? '✗' : '✓'} ${ev.name} (${ev.durationMs}ms)`,
        )
        break
      case 'permission_request':
        await askPermission(ev.request)
        break
      case 'error':
        console.error(`${ev.retryable ? 'Reintentando' : 'Error'}: ${ev.error}`)
        break
      case 'done':
        ok = ev.reason === 'completed'
        if (!ok) console.error(`(terminado: ${ev.reason})`)
        break
    }
  }
  const { total } = harness.usage
  const context = harness.usage.context(harness.model)
  console.error(
    `tokens: in ${formatTokens(total.inputTokens)} (cached ${formatTokens(total.cachedTokens ?? 0)})` +
      ` / out ${formatTokens(total.outputTokens)} — ${context.percent}% de contexto`,
  )
  if (!ok) process.exitCode = 1
}

async function askPermission(request: PermissionRequest): Promise<void> {
  const what = request.target
    ? `${request.toolName}(${request.target})`
    : request.toolName
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  const answer = (
    await rl.question(`¿Permitir ${what}? [s]í / [a] siempre / [N]o: `)
  )
    .trim()
    .toLowerCase()
  rl.close()
  if (answer === 's' || answer === 'si' || answer === 'y')
    request.respond('allow_once')
  else if (answer === 'a') request.respond('allow_always')
  else request.respond('deny')
}
````

### `src/core/agent.ts` (cambios)

````diff
@@ -1,5 +1,6 @@
 // El agent loop: llama al modelo, ejecuta las tools que pide y repite.
 import { Channel } from './channel.ts'
+import type { PermissionAnswer, Permissions } from './permissions.ts'
 import type { AgentEvent, AgentEventBody } from './events.ts'
 import { ProviderError, type Provider, type StopReason } from './provider.ts'
 import { errorMessage, type ToolRegistry } from './tools.ts'
@@ -17,6 +18,7 @@ export type AgentOptions = {
   messages?: Message[] // historial previo (resume, paso 17)
   retryBaseMs?: number // espera antes del primer reintento (los tests usan 0)
   sessionId?: string // se pasa al provider para la caché de prompts
+  permissions?: Permissions // sin permisos (tests), todo se permite
 }
 
 // Lo que la UI y los subagentes necesitan de un agente. En el paso 25 lo
@@ -182,11 +184,16 @@ export class Agent implements AgentRunner {
         input: use.input,
       })
       const started = performance.now()
-      const result = await this.opts.tools.run(use.name, use.input, {
-        cwd: this.opts.cwd,
-        signal,
-        agentId: this.id,
-      })
+
+      const denied = await this.checkPermission(use, signal, emit)
+      const result = denied
+        ? { content: denied, isError: true }
+        : await this.opts.tools.run(use.name, use.input, {
+            cwd: this.opts.cwd,
+            signal,
+            agentId: this.id,
+          })
+
       emit({
         type: 'tool_end',
         toolUseId: use.id,
@@ -205,6 +212,50 @@ export class Agent implements AgentRunner {
     return results
   }
 
+  // Devuelve null si se puede ejecutar, o el mensaje para el modelo si no
+  private async checkPermission(
+    use: ToolUse,
+    signal: AbortSignal,
+    emit: Emit,
+  ): Promise<string | null> {
+    const permissions = this.opts.permissions
+    const tool = this.opts.tools.get(use.name)
+    // Sin permisos configurados (tests) o tool inexistente: el registry se encarga
+    if (!permissions || !tool) return null
+    // Con un input inválido no hay nada que ejecutar: el registry dará el error
+    const parsed = tool.schema.safeParse(use.input)
+    if (!parsed.success) return null
+
+    const target = tool.permissionTarget?.(parsed.data)
+    const decision = permissions.evaluate(tool, target)
+    if (decision === 'allow') return null
+    if (decision === 'deny' || !permissions.interactive) {
+      return permissions.denialMessage(tool, false)
+    }
+
+    // "ask": emitimos la petición y esperamos a que la UI llame a respond()
+    const { promise, resolve } = Promise.withResolvers<PermissionAnswer>()
+    const onAbort = () => resolve('deny')
+    signal.addEventListener('abort', onAbort, { once: true })
+    emit({
+      type: 'permission_request',
+      request: {
+        requestId: newId(),
+        toolName: use.name,
+        input: use.input,
+        target,
+        respond: resolve,
+      },
+    })
+    const answer = await promise
+    signal.removeEventListener('abort', onAbort)
+
+    if (answer === 'deny') return permissions.denialMessage(tool, true)
+    if (answer === 'allow_always')
+      await permissions.allowAlways(tool.name, target)
+    return null
+  }
+
   private addMessage(message: Message, emit: Emit) {
     this.messages.push(message)
     emit({ type: 'message_added', message })
````

### `src/core/events.ts` (archivo completo)

````ts
// Todo lo que pasa dentro del agente sale como un evento. La UI, el modo headless,
// las sesiones y los tests solo escuchan eventos: ninguno conoce el loop por dentro.
import type { PermissionRequest } from './permissions.ts'
import type { StopReason } from './provider.ts'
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

// parentAgentId lo usan los subagentes (paso 23)
type EventBase = { agentId: string; parentAgentId?: string }

export type AgentEvent = EventBase & AgentEventBody
````

### `src/core/permissions.ts` (nuevo)

````ts
// Permisos: decide si una tool se ejecuta sin preguntar, se pregunta o se bloquea.
//
// Reglas en la config: "read", "bash(git *)", "edit(src/**)", "mcp__github__*".
// El `*` encaja con cualquier texto (también "/"). Orden de evaluación:
//   1. deny  → bloquea siempre
//   2. modo plan → bloquea todo lo que no sea de solo lectura
//   3. ask   → pregunta aunque otra regla lo permita
//   4. allow → permite
//   5. por defecto: solo lectura se permite; el resto se pregunta
//      (en modo acceptEdits, write/edit también se permiten)
import { updateConfigFile, type Config } from './config.ts'
import type { AnyTool } from './tools.ts'

export type PermissionMode = 'default' | 'acceptEdits' | 'plan'
export type PermissionRule = { tool: string; pattern?: string }
export type PermissionAnswer = 'allow_once' | 'allow_always' | 'deny'
export type Decision = 'allow' | 'ask' | 'deny'

export type PermissionRequest = {
  requestId: string
  toolName: string
  input: unknown
  target?: string // lo que devolvió permissionTarget
  respond(answer: PermissionAnswer): void
}

// Las tools que modifican archivos (para el modo acceptEdits)
const EDIT_TOOLS = new Set(['write', 'edit'])

export function parseRule(rule: string): PermissionRule {
  const match = /^([^(]+)\((.*)\)$/.exec(rule.trim())
  return match ? { tool: match[1]!, pattern: match[2]! } : { tool: rule.trim() }
}

export function formatRule(rule: PermissionRule): string {
  return rule.pattern === undefined
    ? rule.tool
    : `${rule.tool}(${rule.pattern})`
}

export function matchesRule(
  rule: PermissionRule,
  toolName: string,
  target?: string,
): boolean {
  if (!wildcard(rule.tool).test(toolName)) return false
  if (rule.pattern === undefined) return true
  return target !== undefined && wildcard(rule.pattern).test(target)
}

function wildcard(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replaceAll('*', '.*')
  return new RegExp(`^${escaped}$`)
}

export class Permissions {
  mode: PermissionMode
  private allow: PermissionRule[]
  private ask: PermissionRule[]
  private deny: PermissionRule[]

  constructor(
    config: Config['permissions'],
    // Dónde guardar las reglas de "permitir siempre" (config.local.json)
    private savePath?: string,
    // false = nadie puede responder (headless --no-interactive): "ask" se trata como "deny"
    readonly interactive = true,
  ) {
    this.mode = config.mode
    this.allow = config.allow.map(parseRule)
    this.ask = config.ask.map(parseRule)
    this.deny = config.deny.map(parseRule)
  }

  evaluate(tool: AnyTool, target?: string): Decision {
    const matches = (rules: PermissionRule[]) =>
      rules.some((rule) => matchesRule(rule, tool.name, target))

    if (matches(this.deny)) return 'deny'
    if (this.mode === 'plan' && !tool.readOnly) return 'deny'
    if (matches(this.ask)) return 'ask'
    if (matches(this.allow)) return 'allow'
    if (tool.readOnly) return 'allow'
    if (this.mode === 'acceptEdits' && EDIT_TOOLS.has(tool.name)) return 'allow'
    return 'ask'
  }

  async allowAlways(toolName: string, target?: string): Promise<void> {
    const rule: PermissionRule = { tool: toolName, pattern: target }
    this.allow.push(rule)
    if (this.savePath) {
      await updateConfigFile(this.savePath, {
        permissions: { allow: [formatRule(rule)] },
      })
    }
  }

  // Mensaje que recibe el modelo cuando no se ejecuta la tool
  denialMessage(tool: AnyTool, byUser: boolean): string {
    if (byUser) {
      return 'El usuario ha denegado el permiso para esta acción. No la repitas; si no está claro cómo seguir, pregunta al usuario.'
    }
    if (this.mode === 'plan' && !tool.readOnly) {
      return 'Estás en modo plan (solo lectura): no puedes modificar nada. Investiga y propón un plan.'
    }
    return 'Esta acción está bloqueada por la configuración de permisos.'
  }
}
````

### `src/core/permissions.test.ts` (nuevo)

````ts
import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { MockProvider } from '../providers/mock.ts'
import { Agent } from './agent.ts'
import type { AgentEvent } from './events.ts'
import {
  matchesRule,
  parseRule,
  Permissions,
  type PermissionAnswer,
} from './permissions.ts'
import { defineTool, ToolRegistry } from './tools.ts'

const readTool = defineTool({
  name: 'read',
  description: '',
  schema: z.object({ path: z.string() }),
  readOnly: true,
  permissionTarget: (i) => i.path,
  async execute() {
    return 'contenido'
  },
})
const bashTool = defineTool({
  name: 'bash',
  description: '',
  schema: z.object({ command: z.string() }),
  readOnly: false,
  permissionTarget: (i) => i.command,
  async execute(i) {
    return `ejecutado: ${i.command}`
  },
})
const editTool = { ...bashTool, name: 'edit' }

const perms = (
  p: Partial<{
    mode: 'default' | 'acceptEdits' | 'plan'
    allow: string[]
    ask: string[]
    deny: string[]
  }>,
) => new Permissions({ mode: 'default', allow: [], ask: [], deny: [], ...p })

test('parseRule y matchesRule', () => {
  expect(parseRule('bash(git *)')).toEqual({ tool: 'bash', pattern: 'git *' })
  expect(parseRule('read')).toEqual({ tool: 'read' })
  expect(
    matchesRule(parseRule('bash(git *)'), 'bash', 'git log src/a.ts'),
  ).toBe(true)
  expect(matchesRule(parseRule('bash(git *)'), 'bash', 'rm -rf /')).toBe(false)
  expect(matchesRule(parseRule('mcp__github__*'), 'mcp__github__issues')).toBe(
    true,
  )
  expect(matchesRule(parseRule('edit(src/*)'), 'edit', 'src/a/b.ts')).toBe(true)
})

test('defaults: solo lectura se permite, el resto se pregunta', () => {
  expect(perms({}).evaluate(readTool, 'a.ts')).toBe('allow')
  expect(perms({}).evaluate(bashTool, 'ls')).toBe('ask')
})

test('orden: deny > plan > ask > allow', () => {
  expect(
    perms({ allow: ['bash'], deny: ['bash(rm *)'] }).evaluate(
      bashTool,
      'rm -rf x',
    ),
  ).toBe('deny')
  expect(perms({ allow: ['bash'] }).evaluate(bashTool, 'ls')).toBe('allow')
  expect(perms({ ask: ['read(.env)'] }).evaluate(readTool, '.env')).toBe('ask')
  expect(
    perms({ mode: 'plan', allow: ['bash'] }).evaluate(bashTool, 'ls'),
  ).toBe('deny')
  expect(perms({ mode: 'plan' }).evaluate(readTool, 'a')).toBe('allow')
})

test('acceptEdits permite editar pero no bash', () => {
  expect(perms({ mode: 'acceptEdits' }).evaluate(editTool, 'a.ts')).toBe(
    'allow',
  )
  expect(perms({ mode: 'acceptEdits' }).evaluate(bashTool, 'ls')).toBe('ask')
})

// --- Integración con el agente ---

function agentWith(permissions: Permissions) {
  return new Agent({
    provider: new MockProvider([
      { toolCalls: [{ name: 'bash', input: { command: 'ls' } }] },
      { text: 'fin' },
      { toolCalls: [{ name: 'bash', input: { command: 'ls' } }] },
      { text: 'fin' },
    ]),
    model: 'mock',
    tools: new ToolRegistry([bashTool, readTool]),
    system: '',
    cwd: '.',
    permissions,
  })
}

async function runAnswering(agent: Agent, answer: PermissionAnswer) {
  const events: AgentEvent[] = []
  for await (const ev of agent.run('hi', new AbortController().signal)) {
    events.push(ev)
    if (ev.type === 'permission_request') ev.request.respond(answer)
  }
  return events
}

test('el agente pregunta y respeta "deny"', async () => {
  const agent = agentWith(perms({}))
  const events = await runAnswering(agent, 'deny')
  expect(events.some((e) => e.type === 'permission_request')).toBe(true)
  expect(events.find((e) => e.type === 'tool_end')).toMatchObject({
    isError: true,
  })
  expect(agent.messages[2]!.content[0]).toMatchObject({
    type: 'tool_result',
    isError: true,
  })
})

test('"allow_once" ejecuta la tool', async () => {
  const events = await runAnswering(agentWith(perms({})), 'allow_once')
  expect(events.find((e) => e.type === 'tool_end')).toMatchObject({
    isError: false,
    result: 'ejecutado: ls',
  })
})

let dir: string | undefined
afterEach(() => dir && rm(dir, { recursive: true, force: true }))

test('"allow_always" no vuelve a preguntar y guarda la regla', async () => {
  dir = await mkdtemp(join(tmpdir(), 'kyubi-perms-'))
  const savePath = join(dir, 'config.local.json')
  const agent = agentWith(
    new Permissions(
      { mode: 'default', allow: [], ask: [], deny: [] },
      savePath,
    ),
  )
  const first = await runAnswering(agent, 'allow_always')
  expect(first.filter((e) => e.type === 'permission_request')).toHaveLength(1)
  const second = await runAnswering(agent, 'deny')
  expect(second.filter((e) => e.type === 'permission_request')).toHaveLength(0)
  expect(await Bun.file(savePath).json()).toEqual({
    permissions: { allow: ['bash(ls)'] },
  })
})

test('sin interactividad, lo que haya que preguntar se deniega', async () => {
  const agent = agentWith(
    new Permissions(
      { mode: 'default', allow: [], ask: [], deny: [] },
      undefined,
      false,
    ),
  )
  const events = await runAnswering(agent, 'allow_once')
  expect(events.some((e) => e.type === 'permission_request')).toBe(false)
  expect(events.find((e) => e.type === 'tool_end')).toMatchObject({
    isError: true,
  })
})
````

## Comprueba

```bash
bun test                                         # 51 tests
bun src/cli.ts -p "ejecuta ls" --provider openai # te preguntará por stdin
bun src/cli.ts -p "ejecuta ls" --provider openai --no-interactive   # se deniega solo
bun src/cli.ts -p "..." --mode plan              # solo lectura
```

---

[← Paso 9](09-config.md) · [Índice](../ROADMAP.md) · [Paso 11 →](11-paralelo.md)
