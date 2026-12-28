[← Paso 21](21-skills.md) · [Índice](../ROADMAP.md) · [Paso 23 →](23-subagentes.md)

# Paso 22 — MCP

*Fase F — Extensibilidad*

**Objetivo**: usar tools de terceros sin escribirlas.

MCP (Model Context Protocol) es un protocolo JSON-RPC: el cliente se conecta a un servidor (por stdio, lanzando un proceso, o por HTTP), le pide sus tools (`tools/list`) y las ejecuta (`tools/call`). La configuración tiene el mismo formato que Claude Code:

```json
{
  "mcpServers": {
    "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."] },
    "context7": { "type": "http", "url": "https://mcp.context7.com/mcp" }
  }
}
```

`McpManager` conecta todos los servidores en paralelo al arrancar (un servidor que falla no impide arrancar) y envuelve cada tool en una tool de kyubi llamada `mcp__<servidor>__<tool>`. Como son tools normales, pasan por los mismos permisos y hooks (`"allow": ["mcp__context7__*"]`). Usan `jsonSchema` (paso 4) para darle al modelo el schema del servidor tal cual, y la anotación `readOnlyHint` decide si son de solo lectura.

`/mcp` muestra el estado y `/mcp reconnect <nombre>` reconecta. Al salir, `harness.close()` cierra los servidores.

## Instala

````bash
bun add @modelcontextprotocol/sdk
````

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `src/harness.ts` (cambios)

````diff
@@ -22,6 +22,7 @@ import { errorMessage, ToolRegistry } from './core/tools.ts'
 import { messageText, newId, type Message, type Usage } from './core/types.ts'
 import { UsageTracker } from './core/usage.ts'
 import { HookRunner } from './hooks/runner.ts'
+import { McpManager } from './mcp/manager.ts'
 import { createProvider } from './providers/index.ts'
 import {
   loadSkills,
@@ -66,6 +67,7 @@ export class Harness {
   readonly cwd: string
   system: string
   readonly hooks: HookRunner
+  readonly mcp: McpManager
   readonly tools: ToolRegistry
   readonly permissions: Permissions
   readonly commands: CommandRegistry
@@ -102,10 +104,31 @@ export class Harness {
       skills,
       session,
     })
+    await harness.connectMcp()
     await harness.sessionStart(session ? 'resume' : 'new')
     return harness
   }
 
+  // Conecta los servidores MCP y registra sus tools
+  async connectMcp(): Promise<void> {
+    await this.mcp.connectAll()
+    for (const tool of this.mcp.tools()) this.tools.register(tool)
+  }
+
+  async reconnectMcp(name: string): Promise<void> {
+    this.tools.unregister((tool) => tool.name.startsWith(`mcp__${name}__`))
+    await this.mcp.connect(name)
+    for (const tool of this.mcp.tools()) {
+      if (!this.tools.get(tool.name)) this.tools.register(tool)
+    }
+  }
+
+  // Al salir: cerrar los servidores MCP y terminar de escribir la sesión
+  async close(): Promise<void> {
+    await this.mcp.close()
+    await this.flush()
+  }
+
   // SessionStart: lo que devuelvan los hooks se añade al system prompt
   async sessionStart(source: 'new' | 'resume'): Promise<void> {
     if (!this.hooks.has('SessionStart')) return
@@ -125,6 +148,7 @@ export class Harness {
       this.provider,
       this.config.model ?? this.provider.models()[0]!.id,
     )
+    this.mcp = new McpManager(this.config.mcpServers, this.cwd)
     this.hooks = new HookRunner(
       this.config.hooks,
       this.cwd,
````

### `src/headless.ts` (cambios)

````diff
@@ -81,7 +81,7 @@ export async function runHeadless(opts: HeadlessOptions): Promise<void> {
     `tokens: in ${formatTokens(total.inputTokens)} (cached ${formatTokens(total.cachedTokens ?? 0)})` +
       ` / out ${formatTokens(total.outputTokens)} — ${context.percent}% de contexto`,
   )
-  await harness.flush()
+  await harness.close()
   console.error(`sesión: ${harness.session.id}`)
   if (!ok) process.exitCode = 1
 }
````

### `src/commands/builtin.ts` (cambios)

````diff
@@ -293,6 +293,35 @@ export function builtinCommands(): Command[] {
         return handled
       },
     },
+    {
+      name: 'mcp',
+      description: 'Estado de los servidores MCP (o /mcp reconnect <nombre>)',
+      argsHint: '[reconnect <nombre>]',
+      source: 'builtin',
+      async run({ args, harness, print }) {
+        const [action, name] = args.split(/\s+/)
+        if (action === 'reconnect' && name) {
+          await harness.reconnectMcp(name)
+        }
+        const statuses = harness.mcp.status()
+        if (!statuses.length) {
+          print(
+            'No hay servidores MCP configurados (sección "mcpServers" de la config)',
+          )
+          return handled
+        }
+        const icon = { connecting: '⋯', connected: '✓', failed: '✗' }
+        print(
+          statuses
+            .map(
+              (s) =>
+                `${icon[s.state]} ${s.name}: ${s.state === 'failed' ? s.error : `${s.toolCount} tools`}`,
+            )
+            .join('\n'),
+        )
+        return handled
+      },
+    },
     {
       name: 'tasks',
       description: 'Muestra la lista de tareas',
````

### `src/core/config.ts` (cambios)

````diff
@@ -4,6 +4,7 @@
 import { join } from 'node:path'
 import { z } from 'zod'
 import { HooksSchema } from '../hooks/types.ts'
+import { McpServerConfigSchema } from '../mcp/types.ts'
 import { kyubiHome, projectDir } from './paths.ts'
 
 // Schema-first: el tipo Config se deriva del schema, no se escribe dos veces.
@@ -20,7 +21,7 @@ export const ConfigSchema = z.object({
     })
     .prefault({}),
   hooks: HooksSchema.default({}), // paso 20
-  mcpServers: z.record(z.string(), z.unknown()).default({}), // se refina en el paso 22
+  mcpServers: z.record(z.string(), McpServerConfigSchema).default({}), // paso 22
   env: z.record(z.string(), z.string()).default({}), // variables para los comandos
   compaction: z
     .object({
````

### `src/core/tools.ts` (cambios)

````diff
@@ -65,6 +65,12 @@ export class ToolRegistry {
     this.tools.set(tool.name, tool)
   }
 
+  // Quita las tools que cumplan la condición (p.ej. las de un servidor MCP al reconectar)
+  unregister(predicate: (tool: AnyTool) => boolean): void {
+    for (const tool of this.list())
+      if (predicate(tool)) this.tools.delete(tool.name)
+  }
+
   get(name: string): AnyTool | undefined {
     return this.tools.get(name)
   }
````

### `src/mcp/manager.ts` (nuevo)

````ts
// Cliente MCP: conecta con los servidores de la config y convierte sus tools en
// tools de kyubi (mcp__<servidor>__<tool>), que pasan por permisos y hooks igual que las demás.
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { z } from 'zod'
import { defineTool, type AnyTool } from '../core/tools.ts'
import type { McpServerConfig, McpServerStatus } from './types.ts'

const CONNECT_TIMEOUT_MS = 30_000

type Connection = { client: Client; tools: AnyTool[] }

export class McpManager {
  private connections = new Map<string, Connection>()
  private statuses = new Map<string, McpServerStatus>()

  constructor(
    private servers: Record<string, McpServerConfig>,
    private cwd: string,
  ) {}

  // Conecta todos en paralelo. Un servidor que falla no impide arrancar.
  async connectAll(): Promise<void> {
    await Promise.all(
      Object.keys(this.servers).map((name) => this.connect(name)),
    )
  }

  async connect(name: string): Promise<void> {
    const config = this.servers[name]
    if (!config) throw new Error(`No hay ningún servidor MCP llamado ${name}`)
    await this.disconnect(name)
    this.statuses.set(name, { name, state: 'connecting', toolCount: 0 })
    try {
      const client = new Client({ name: 'kyubi', version: '0.1.0' })
      await withTimeout(
        client.connect(this.transport(config)),
        CONNECT_TIMEOUT_MS,
      )
      const { tools } = await client.listTools()
      const wrapped = tools.map((tool) => wrapTool(name, client, tool))
      this.connections.set(name, { client, tools: wrapped })
      this.statuses.set(name, {
        name,
        state: 'connected',
        toolCount: wrapped.length,
      })
    } catch (error) {
      this.statuses.set(name, {
        name,
        state: 'failed',
        error: String(error),
        toolCount: 0,
      })
    }
  }

  tools(): AnyTool[] {
    return [...this.connections.values()].flatMap(
      (connection) => connection.tools,
    )
  }

  status(): McpServerStatus[] {
    return [...this.statuses.values()]
  }

  async close(): Promise<void> {
    await Promise.all(
      [...this.connections.keys()].map((name) => this.disconnect(name)),
    )
  }

  private async disconnect(name: string) {
    const connection = this.connections.get(name)
    this.connections.delete(name)
    await connection?.client.close().catch(() => {})
  }

  private transport(config: McpServerConfig) {
    if (config.type === 'http') {
      return new StreamableHTTPClientTransport(new URL(config.url), {
        requestInit: { headers: config.headers },
      })
    }
    return new StdioClientTransport({
      command: config.command,
      args: config.args,
      env: { ...(process.env as Record<string, string>), ...config.env },
      cwd: this.cwd,
      stderr: 'ignore', // los logs del servidor ensuciarían la TUI
    })
  }
}

type McpTool = {
  name: string
  description?: string
  inputSchema: Record<string, unknown>
  annotations?: { readOnlyHint?: boolean }
}

function wrapTool(server: string, client: Client, tool: McpTool): AnyTool {
  const { $schema: _, ...jsonSchema } = tool.inputSchema
  return defineTool({
    // Los providers solo aceptan [a-zA-Z0-9_-] y como mucho 64 caracteres
    name: `mcp__${server}__${tool.name}`
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 64),
    description:
      tool.description ?? `Tool ${tool.name} del servidor MCP ${server}`,
    // La validación la hace el servidor; al modelo le mandamos su JSON Schema tal cual
    schema: z.record(z.string(), z.unknown()),
    jsonSchema,
    readOnly: tool.annotations?.readOnlyHint ?? false,
    async execute(input, ctx) {
      const result = await client.callTool(
        { name: tool.name, arguments: input },
        undefined,
        {
          signal: ctx.signal,
        },
      )
      const content = (result.content ?? []) as {
        type: string
        text?: string
      }[]
      const text = content
        .map((block) =>
          block.type === 'text' ? block.text : `[${block.type}]`,
        )
        .join('\n')
      if (result.isError)
        throw new Error(text || 'La tool MCP devolvió un error')
      return text
    },
  })
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`Sin respuesta en ${ms / 1000}s`)), ms),
    ),
  ])
}
````

### `src/mcp/types.ts` (nuevo)

````ts
import { z } from 'zod'

// Mismo formato que Claude Code:
// { "mcpServers": {
//     "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."] },
//     "context7": { "type": "http", "url": "https://mcp.context7.com/mcp" } } }
export const McpServerConfigSchema = z.union([
  z.object({
    type: z.literal('stdio').optional(),
    command: z.string(),
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).optional(),
  }),
  z.object({
    type: z.literal('http'),
    url: z.url(),
    headers: z.record(z.string(), z.string()).optional(),
  }),
])
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>

export type McpServerStatus = {
  name: string
  state: 'connecting' | 'connected' | 'failed'
  error?: string
  toolCount: number
}
````

### `src/ui/app.tsx` (cambios)

````diff
@@ -322,7 +322,7 @@ export async function startTui(opts: { resume?: string } = {}): Promise<void> {
           harness={harness}
           onExit={async () => {
             renderer?.destroy()
-            await harness.session.flush() // que no se pierda lo último de la sesión
+            await harness.close() // cierra los MCP y termina de guardar la sesión
             process.exit(0)
           }}
         />
````

### `src/mcp/mcp.test.ts` (nuevo)

````ts
import { afterEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import { ConfigSchema } from '../core/config.ts'
import { Harness } from '../harness.ts'
import { MockProvider } from '../providers/mock.ts'
import { McpManager } from './manager.ts'

const server = {
  command: 'bun',
  args: [join(import.meta.dir, 'fixtures/test-server.ts')],
}
let manager: McpManager | undefined
let harness: Harness | undefined
afterEach(async () => {
  await manager?.close()
  await harness?.close()
  manager = harness = undefined
})

const ctx = { cwd: '.', signal: new AbortController().signal, agentId: 'test' }

test('conecta por stdio y envuelve las tools', async () => {
  manager = new McpManager(
    { test: { ...server, type: 'stdio' } },
    process.cwd(),
  )
  await manager.connectAll()
  expect(manager.status()).toEqual([
    { name: 'test', state: 'connected', toolCount: 2 },
  ])
  const [add, fail] = manager.tools()
  expect(add!.name).toBe('mcp__test__add')
  expect(add!.readOnly).toBe(true) // por la anotación readOnlyHint
  expect(add!.jsonSchema).toMatchObject({
    properties: { a: { type: 'number' } },
  })
  expect(await add!.execute({ a: 2, b: 3 }, ctx)).toBe('5')
  expect(add!.execute({}, ctx)).rejects.toThrow()
  expect(fail!.execute({}, ctx)).rejects.toThrow('algo salió mal')
})

test('un servidor que no arranca queda como failed sin romper nada', async () => {
  manager = new McpManager(
    { roto: { command: 'no-existe-este-comando', args: [] } },
    process.cwd(),
  )
  await manager.connectAll()
  expect(manager.status()[0]).toMatchObject({ name: 'roto', state: 'failed' })
  expect(manager.tools()).toEqual([])
})

test('el agente usa una tool MCP', async () => {
  const provider = new MockProvider([
    { toolCalls: [{ name: 'mcp__test__add', input: { a: 20, b: 22 } }] },
    { text: 'hecho' },
  ])
  harness = new Harness({
    config: ConfigSchema.parse({
      provider: 'mock',
      mcpServers: { test: server },
      permissions: { allow: ['mcp__test__*'] },
    }),
    cwd: process.cwd(),
    provider,
  })
  await harness.connectMcp()
  await Array.fromAsync(harness.submit('suma', new AbortController().signal))
  expect(
    provider.requests[0]!.tools.some((t) => t.name === 'mcp__test__add'),
  ).toBe(true)
  expect(harness.agent.messages[2]!.content[0]).toMatchObject({
    type: 'tool_result',
    content: '42',
  })
})
````

### `src/mcp/fixtures/test-server.ts` (nuevo)

````ts
// Servidor MCP mínimo para los tests (se ejecuta con `bun test-server.ts`, por stdio)
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

const server = new McpServer({ name: 'test', version: '1.0.0' })

server.registerTool(
  'add',
  {
    description: 'Suma dos números',
    inputSchema: { a: z.number(), b: z.number() },
    annotations: { readOnlyHint: true },
  },
  async ({ a, b }) => ({ content: [{ type: 'text', text: String(a + b) }] }),
)

server.registerTool(
  'fail',
  { description: 'Siempre falla', inputSchema: {} },
  async () => ({
    content: [{ type: 'text', text: 'algo salió mal' }],
    isError: true,
  }),
)

await server.connect(new StdioServerTransport())
````

## Comprueba

```bash
bun test     # 110 tests contra un servidor MCP real por stdio (src/mcp/fixtures/test-server.ts)
```

---

[← Paso 21](21-skills.md) · [Índice](../ROADMAP.md) · [Paso 23 →](23-subagentes.md)
