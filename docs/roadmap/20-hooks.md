[← Paso 19](19-compaction.md) · [Índice](../ROADMAP.md) · [Paso 21 →](21-skills.md)

# Paso 20 — Hooks

*Fase F — Extensibilidad*

**Objetivo**: automatizar acciones alrededor del agente con scripts propios.

```json
{
  "hooks": {
    "PostToolUse": [{ "matcher": "edit|write", "command": "bun fmt src" }],
    "PreToolUse": [{ "matcher": "bash", "command": "grep -q 'rm -rf' && { echo 'Nada de rm -rf' >&2; exit 2; } || true" }]
  }
}
```

| Evento | Cuándo | Qué puede hacer |
|---|---|---|
| `PreToolUse` | Antes de una tool (y antes del permiso) | Bloquearla o cambiar su input |
| `PostToolUse` | Después | Añadir información al resultado |
| `UserPromptSubmit` | Al enviar un mensaje | Bloquearlo o añadirle contexto |
| `SessionStart` | Al abrir kyubi | Añadir contexto al system prompt |
| `Stop` | Cuando el agente termina | Pedirle que siga (una vez, para evitar bucles) |

El hook recibe un JSON por stdin (`HookInput`) y responde con el exit code: **0** = ok (stdout puede traer un `HookResult` en JSON, o texto que se toma como contexto), **2** = bloquear (stderr es el motivo, que se le pasa al modelo), **otro** = error del hook: se avisa, pero no bloquea. Se ejecutan con timeout y en orden; si uno bloquea, los siguientes no se ejecutan.

## Instala

No hay dependencias nuevas en este paso.

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `src/harness.ts` (cambios)

````diff
@@ -21,6 +21,7 @@ import { TaskStore } from './core/tasks.ts'
 import { errorMessage, ToolRegistry } from './core/tools.ts'
 import { messageText, newId, type Message, type Usage } from './core/types.ts'
 import { UsageTracker } from './core/usage.ts'
+import { HookRunner } from './hooks/runner.ts'
 import { createProvider } from './providers/index.ts'
 import {
   checkpointsAfter,
@@ -56,7 +57,8 @@ export type CreateOptions = {
 export class Harness {
   readonly config: Config
   readonly cwd: string
-  readonly system: string
+  system: string
+  readonly hooks: HookRunner
   readonly tools: ToolRegistry
   readonly permissions: Permissions
   readonly commands: CommandRegistry
@@ -83,7 +85,7 @@ export class Harness {
     } else if (opts.resume) {
       session = await SessionStore.find(cwd, opts.resume)
     }
-    return new Harness({
+    const harness = new Harness({
       config,
       cwd,
       interactive: opts.interactive,
@@ -91,6 +93,18 @@ export class Harness {
       commands,
       session,
     })
+    await harness.sessionStart(session ? 'resume' : 'new')
+    return harness
+  }
+
+  // SessionStart: lo que devuelvan los hooks se añade al system prompt
+  async sessionStart(source: 'new' | 'resume'): Promise<void> {
+    if (!this.hooks.has('SessionStart')) return
+    const result = await this.hooks.run({ event: 'SessionStart', source })
+    if (result.additionalContext) {
+      this.system += `\n\n# Contexto de los hooks\n\n${result.additionalContext}`
+      this.agent = this.createAgent(this.agent.messages)
+    }
   }
 
   constructor(opts: HarnessOptions) {
@@ -102,6 +116,11 @@ export class Harness {
       this.provider,
       this.config.model ?? this.provider.models()[0]!.id,
     )
+    this.hooks = new HookRunner(
+      this.config.hooks,
+      this.cwd,
+      () => this.session.id,
+    )
     // Las variables de `env` de la config llegan así a los comandos de bash
     Object.assign(process.env, this.config.env)
 
@@ -136,6 +155,7 @@ export class Harness {
       cwd: this.cwd,
       sessionId: this.session.id,
       permissions: this.permissions,
+      hooks: this.hooks,
       reminder: () => this.tasks.reminder(),
       maybeCompact: (messages, lastUsage, signal) =>
         this.maybeCompact(messages, lastUsage, signal),
@@ -237,12 +257,51 @@ export class Harness {
       if (prompt === undefined) return
       text = prompt
     }
+    // UserPromptSubmit: los hooks pueden bloquear el mensaje o añadirle contexto
+    if (this.hooks.has('UserPromptSubmit')) {
+      const result = await this.hooks.run({
+        event: 'UserPromptSubmit',
+        prompt: text,
+      })
+      for (const warning of result.warnings ?? [])
+        yield this.notice(warning, 'error')
+      if (result.decision === 'block') {
+        yield this.notice(
+          `Mensaje bloqueado por un hook: ${result.reason ?? ''}`,
+          'error',
+        )
+        return
+      }
+      if (result.additionalContext) {
+        text += `\n\n<hook>\n${result.additionalContext}\n</hook>`
+      }
+    }
+
+    yield* this.runAgent(text, signal)
+
+    // Stop: un hook puede pedir que el agente siga (una vez, para evitar bucles)
+    if (this.hooks.has('Stop') && !signal.aborted) {
+      const result = await this.hooks.run({ event: 'Stop' })
+      if (result.decision === 'block' && result.reason) {
+        yield* this.runAgent(result.reason, signal)
+      }
+    }
+  }
+
+  private async *runAgent(
+    text: string,
+    signal: AbortSignal,
+  ): AsyncIterable<AgentEvent> {
     for await (const event of this.agent.run(text, signal)) {
       this.record(event)
       yield event
     }
   }
 
+  private notice(text: string, level: 'info' | 'error' = 'info'): AgentEvent {
+    return { type: 'notice', level, text, agentId: 'main' }
+  }
+
   // Lo que hay que guardar de cada evento
   private record(event: AgentEvent): void {
     if (event.parentAgentId) return // los subagentes tienen su propia sesión (paso 23)
````

### `src/core/agent.ts` (cambios)

````diff
@@ -1,4 +1,5 @@
 // El agent loop: llama al modelo, ejecuta las tools que pide y repite.
+import type { HookRunner } from '../hooks/runner.ts'
 import { Channel } from './channel.ts'
 import type { AgentEvent, AgentEventBody } from './events.ts'
 import { Mutex } from './mutex.ts'
@@ -30,6 +31,7 @@ export type AgentOptions = {
   // Texto que se añade al final de cada petición sin guardarlo en el historial
   // (p.ej. el recordatorio de tareas abiertas)
   reminder?: () => string | undefined
+  hooks?: HookRunner // paso 20
   // Antes de cada llamada al modelo: si devuelve algo, el historial se sustituye por
   // la versión compactada (paso 19). Lo decide el harness, que conoce la config.
   maybeCompact?: (
@@ -260,15 +262,55 @@ export class Agent implements AgentRunner {
     })
     const started = performance.now()
 
-    const denied = await this.checkPermission(use, signal, emit)
+    const hooks = this.opts.hooks
+    const warn = (warnings?: string[]) =>
+      warnings?.forEach((text) =>
+        emit({ type: 'notice', level: 'error', text }),
+      )
+
+    // PreToolUse: los hooks pueden bloquear la tool o cambiar su input
+    let input = use.input
+    let blocked: string | undefined
+    if (hooks?.has('PreToolUse')) {
+      const pre = await hooks.run(
+        { event: 'PreToolUse', toolName: use.name, input },
+        use.name,
+      )
+      warn(pre.warnings)
+      if (pre.decision === 'block')
+        blocked = `Bloqueado por un hook: ${pre.reason ?? ''}`
+      if (pre.updatedInput !== undefined) input = pre.updatedInput
+    }
+
+    const denied =
+      blocked ?? (await this.checkPermission({ ...use, input }, signal, emit))
     const result = denied
       ? { content: denied, isError: true }
       : await this.opts.tools.run(
           use.name,
-          use.input,
+          input,
           this.toolContext(signal, emit),
         )
 
+    // PostToolUse: los hooks pueden añadir información para el modelo
+    if (!denied && hooks?.has('PostToolUse')) {
+      const post = await hooks.run(
+        {
+          event: 'PostToolUse',
+          toolName: use.name,
+          input,
+          result: result.content,
+          isError: result.isError,
+        },
+        use.name,
+      )
+      warn(post.warnings)
+      if (post.additionalContext)
+        result.content += `\n\n<hook>\n${post.additionalContext}\n</hook>`
+      if (post.decision === 'block')
+        result.content += `\n\n<hook>\n${post.reason ?? ''}\n</hook>`
+    }
+
     emit({
       type: 'tool_end',
       toolUseId: use.id,
````

### `src/core/config.ts` (cambios)

````diff
@@ -3,6 +3,7 @@
 // config.local.json es para tus ajustes personales del proyecto (añádelo a .gitignore).
 import { join } from 'node:path'
 import { z } from 'zod'
+import { HooksSchema } from '../hooks/types.ts'
 import { kyubiHome, projectDir } from './paths.ts'
 
 // Schema-first: el tipo Config se deriva del schema, no se escribe dos veces.
@@ -18,7 +19,7 @@ export const ConfigSchema = z.object({
       deny: z.array(z.string()).default([]),
     })
     .prefault({}),
-  hooks: z.record(z.string(), z.unknown()).default({}), // se refina en el paso 20
+  hooks: HooksSchema.default({}), // paso 20
   mcpServers: z.record(z.string(), z.unknown()).default({}), // se refina en el paso 22
   env: z.record(z.string(), z.string()).default({}), // variables para los comandos
   compaction: z
````

### `src/hooks/runner.ts` (nuevo)

````ts
// Ejecuta los hooks configurados para un evento y combina sus respuestas.
import type {
  HookConfig,
  HookEventName,
  HookInput,
  HookResult,
  HooksConfig,
} from './types.ts'

export class HookRunner {
  constructor(
    private hooks: HooksConfig,
    private cwd: string,
    private sessionId: () => string,
  ) {}

  has(event: HookEventName): boolean {
    return Boolean(this.hooks[event]?.length)
  }

  // `target` es el nombre de la tool (para los matchers de PreToolUse/PostToolUse)
  async run(
    input: DistributiveOmit<HookInput, 'sessionId' | 'cwd'>,
    target?: string,
  ): Promise<HookResult> {
    const configs = (this.hooks[input.event] ?? []).filter((hook) =>
      matches(hook, target),
    )
    const combined: HookResult = {}
    const payload = JSON.stringify({
      ...input,
      sessionId: this.sessionId(),
      cwd: this.cwd,
    })
    // En orden: si uno bloquea, los siguientes no se ejecutan
    for (const hook of configs) {
      const result = await this.exec(hook, payload)
      if (result.warnings)
        combined.warnings = [...(combined.warnings ?? []), ...result.warnings]
      if (result.updatedInput !== undefined)
        combined.updatedInput = result.updatedInput
      if (result.additionalContext) {
        combined.additionalContext = [
          combined.additionalContext,
          result.additionalContext,
        ]
          .filter(Boolean)
          .join('\n')
      }
      if (result.decision === 'block') {
        combined.decision = 'block'
        combined.reason = result.reason
        break
      }
    }
    return combined
  }

  private async exec(hook: HookConfig, payload: string): Promise<HookResult> {
    const proc = Bun.spawn(['bash', '-c', hook.command], {
      cwd: this.cwd,
      stdin: new Blob([payload]),
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, KYUBI_PROJECT_DIR: this.cwd },
    })
    const timer = setTimeout(() => proc.kill(), hook.timeoutMs)
    try {
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      if (code === 2) {
        return {
          decision: 'block',
          reason: stderr.trim() || `Bloqueado por el hook: ${hook.command}`,
        }
      }
      if (code !== 0) {
        return {
          warnings: [
            `El hook "${hook.command}" falló (exit ${code}): ${stderr.trim()}`,
          ],
        }
      }
      return parseOutput(stdout)
    } finally {
      clearTimeout(timer)
    }
  }
}

function matches(hook: HookConfig, target: string | undefined): boolean {
  if (!hook.matcher || hook.matcher === '*' || target === undefined) return true
  return new RegExp(`^(${hook.matcher})$`).test(target)
}

function parseOutput(stdout: string): HookResult {
  const text = stdout.trim()
  if (!text) return {}
  try {
    const data = JSON.parse(text)
    if (typeof data === 'object' && data !== null) return data as HookResult
  } catch {
    // No es JSON: se toma como texto para el modelo
  }
  return { additionalContext: text }
}

// Omit que funciona con uniones (Omit normal las aplana)
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never
````

### `src/hooks/types.ts` (nuevo)

````ts
import { z } from 'zod'

export const HookEventNameSchema = z.enum([
  'PreToolUse', // antes de ejecutar una tool: puede bloquearla o cambiar su input
  'PostToolUse', // después: puede añadir información al resultado
  'UserPromptSubmit', // al enviar un mensaje: puede bloquearlo o añadir contexto
  'SessionStart', // al abrir kyubi: puede añadir contexto al system prompt
  'Stop', // cuando el agente termina: puede pedirle que siga
])
export type HookEventName = z.infer<typeof HookEventNameSchema>

export const HookConfigSchema = z.object({
  matcher: z.string().optional(), // nombre de tool o regex: "edit|write", "bash", "mcp__.*"
  command: z.string(), // se ejecuta con bash
  timeoutMs: z.number().int().positive().default(60_000),
})
export type HookConfig = z.infer<typeof HookConfigSchema>

// En la config: { "hooks": { "PostToolUse": [{ "matcher": "edit|write", "command": "bun fmt" }] } }
export const HooksSchema = z.partialRecord(
  HookEventNameSchema,
  z.array(HookConfigSchema),
)
export type HooksConfig = z.infer<typeof HooksSchema>

// Lo que recibe el hook por stdin (en JSON)
type HookInputBase = { sessionId: string; cwd: string }
export type HookInput = HookInputBase &
  (
    | { event: 'PreToolUse'; toolName: string; input: unknown }
    | {
        event: 'PostToolUse'
        toolName: string
        input: unknown
        result: string
        isError: boolean
      }
    | { event: 'UserPromptSubmit'; prompt: string }
    | { event: 'SessionStart'; source: 'new' | 'resume' }
    | { event: 'Stop' }
  )

// Lo que puede responder por stdout (en JSON). Convención de exit codes:
//   0 → ok (stdout puede traer un HookResult; si no es JSON, se toma como additionalContext)
//   2 → bloquear (stderr es el motivo, que se le pasa al modelo)
//   otro → error del hook: se avisa, pero no bloquea nada
export type HookResult = {
  decision?: 'allow' | 'block'
  reason?: string // si bloquea: se le pasa al modelo
  updatedInput?: unknown // solo PreToolUse
  additionalContext?: string // se añade al contexto del modelo
  warnings?: string[] // errores de hooks (los rellena el runner, no el hook)
}
````

### `src/hooks/hooks.test.ts` (nuevo)

````ts
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigSchema, type ConfigInput } from '../core/config.ts'
import type { AgentEvent } from '../core/events.ts'
import { messageText } from '../core/types.ts'
import { Harness } from '../harness.ts'
import { MockProvider, type MockScript } from '../providers/mock.ts'
import { HookRunner } from './runner.ts'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kyubi-hooks-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

function harness(hooks: ConfigInput['hooks'], script?: MockScript) {
  return new Harness({
    config: ConfigSchema.parse({
      provider: 'mock',
      hooks,
      permissions: { mode: 'acceptEdits', allow: ['bash'] },
    }),
    cwd: dir,
    provider: new MockProvider(script),
  })
}

async function say(h: Harness, text: string): Promise<AgentEvent[]> {
  const events = await Array.fromAsync(
    h.submit(text, new AbortController().signal),
  )
  await h.flush()
  return events
}

test('exit 2 bloquea y stderr es el motivo; stdout JSON se interpreta', async () => {
  const runner = new HookRunner(
    {
      PreToolUse: [
        {
          matcher: 'bash',
          command:
            'grep -q "rm -rf" && { echo "nada de rm -rf" >&2; exit 2; } || true',
          timeoutMs: 5000,
        },
        {
          matcher: 'edit|write',
          command: `echo '{"additionalContext":"ok"}'`,
          timeoutMs: 5000,
        },
      ],
    },
    dir,
    () => 's1',
  )
  expect(
    await runner.run(
      { event: 'PreToolUse', toolName: 'bash', input: { command: 'rm -rf /' } },
      'bash',
    ),
  ).toEqual({
    decision: 'block',
    reason: 'nada de rm -rf',
  })
  expect(
    await runner.run(
      { event: 'PreToolUse', toolName: 'bash', input: { command: 'ls' } },
      'bash',
    ),
  ).toEqual({})
  expect(
    await runner.run(
      { event: 'PreToolUse', toolName: 'write', input: {} },
      'write',
    ),
  ).toEqual({ additionalContext: 'ok' })
})

test('un hook que falla avisa pero no bloquea', async () => {
  const runner = new HookRunner(
    { Stop: [{ command: 'exit 1', timeoutMs: 5000 }] },
    dir,
    () => 's',
  )
  const result = await runner.run({ event: 'Stop' })
  expect(result.decision).toBeUndefined()
  expect(result.warnings?.[0]).toContain('falló (exit 1)')
})

test('PreToolUse bloquea un comando peligroso', async () => {
  const h = harness(
    {
      PreToolUse: [
        {
          matcher: 'bash',
          command:
            'grep -q "rm -rf" && { echo "prohibido" >&2; exit 2; } || true',
        },
      ],
    },
    [
      { toolCalls: [{ name: 'bash', input: { command: 'rm -rf build' } }] },
      { text: 'vale' },
    ],
  )
  await say(h, 'borra build')
  expect(h.agent.messages[2]!.content[0]).toMatchObject({
    type: 'tool_result',
    isError: true,
    content: 'Bloqueado por un hook: prohibido',
  })
})

test('PostToolUse se ejecuta tras editar (p.ej. para formatear)', async () => {
  const h = harness(
    {
      PostToolUse: [
        {
          matcher: 'edit|write',
          command: 'echo formateado >> hooks.log; echo "archivo formateado"',
        },
      ],
    },
    [
      { toolCalls: [{ name: 'write', input: { path: 'a.ts', content: 'x' } }] },
      { text: 'listo' },
    ],
  )
  await say(h, 'crea a.ts')
  expect(await Bun.file(join(dir, 'hooks.log')).text()).toBe('formateado\n')
  expect(h.agent.messages[2]!.content[0]).toMatchObject({
    content: expect.stringContaining('archivo formateado'),
  })
})

test('UserPromptSubmit añade contexto o bloquea', async () => {
  const h = harness({
    UserPromptSubmit: [
      {
        command: `grep -q secreto && { echo "no" >&2; exit 2; } || echo "rama: main"`,
      },
    ],
  })
  await say(h, 'hola')
  expect(messageText(h.agent.messages[0]!)).toContain('rama: main')
  const events = await say(h, 'dime el secreto')
  expect(
    events.some((e) => e.type === 'notice' && e.text.includes('bloqueado')),
  ).toBe(true)
  expect(h.agent.messages).toHaveLength(2)
})

test('Stop puede pedir al agente que siga', async () => {
  const h = harness({
    Stop: [
      {
        command: `test -f done || { touch done; echo '{"decision":"block","reason":"ejecuta los tests"}'; }`,
      },
    ],
  })
  await say(h, 'haz algo')
  expect(h.agent.messages.map(messageText)).toEqual([
    'haz algo',
    'Hola, soy el mock. Has dicho: haz algo',
    'ejecuta los tests',
    'Hola, soy el mock. Has dicho: ejecuta los tests',
  ])
})
````

## Comprueba

```bash
bun test     # 104 tests con scripts de bash reales
```

---

[← Paso 19](19-compaction.md) · [Índice](../ROADMAP.md) · [Paso 21 →](21-skills.md)
