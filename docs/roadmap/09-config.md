[← Paso 8](08-tools-reales.md) · [Índice](../ROADMAP.md) · [Paso 10 →](10-permisos.md)

# Paso 9 — Configuración por capas

*Fase C — Agente útil*

**Objetivo**: un único sitio para los ajustes que usarán permisos, hooks, MCP, modelos...

Capas, de menor a mayor prioridad:

```
defaults → ~/.kyubi/config.json → .kyubi/config.json → .kyubi/config.local.json → flags de la CLI
```

`config.local.json` es para tus ajustes personales del proyecto (las reglas de "permitir siempre" irán ahí): añádelo al `.gitignore` de tus proyectos.

**Patrón schema-first**: `ConfigSchema` es un schema de zod y el tipo `Config` se deriva de él con `z.infer`, así no escribes lo mismo dos veces. `.prefault({})` hace que un objeto ausente se rellene con los defaults de sus campos. Las secciones que todavía no usas (`hooks`, `mcpServers`) empiezan como `z.unknown()` y se refinan en sus pasos.

El merge suma los arrays (las reglas de permisos de todas las capas se acumulan) y en los valores simples gana la capa más alta. Cada capa se valida por separado para que el error diga en qué archivo está el problema.

`core/paths.ts` añade `projectRoot()`: la raíz del repo git, para que `.kyubi/` se encuentre aunque ejecutes kyubi desde una subcarpeta. `KYUBI_HOME` permite usar otra carpeta en vez de `~/.kyubi` (los tests la usan).

El provider por defecto pasa a ser `openai`. Para seguir usando el mock: `--provider mock`, o `{"provider": "mock"}` en `~/.kyubi/config.json`.

## Instala

No hay dependencias nuevas en este paso.

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `src/cli.ts` (cambios)

````diff
@@ -6,7 +6,7 @@ const { values, positionals } = parseArgs({
   args: Bun.argv.slice(2),
   options: {
     print: { type: 'string', short: 'p' },
-    provider: { type: 'string', default: 'mock' },
+    provider: { type: 'string' },
     model: { type: 'string', short: 'm' },
     help: { type: 'boolean', short: 'h' },
   },
@@ -19,7 +19,7 @@ if (values.help) {
        kyubi logout <provider>
 
   -p, --print <prompt>    Modo headless: ejecuta el prompt e imprime la respuesta
-      --provider <id>     Provider a usar (por defecto: mock)
+      --provider <id>     Provider a usar (por defecto: el de la config, o openai)
   -m, --model <id>        Modelo a usar
   -h, --help              Muestra esta ayuda`)
   process.exit(0)
````

### `src/harness.ts` (archivo completo)

````ts
// El Harness junta todas las piezas (config, provider, tools, agente...) y es lo único
// que usan la TUI y el modo headless. Si algo se puede hacer desde la TUI, se hace
// llamando a un método de aquí, así que también funciona en headless.
import { Agent } from './core/agent.ts'
import { loadConfig, type Config, type ConfigInput } from './core/config.ts'
import type { AgentEvent } from './core/events.ts'
import { findModel, type ModelInfo, type Provider } from './core/provider.ts'
import { ToolRegistry } from './core/tools.ts'
import { newId } from './core/types.ts'
import { UsageTracker } from './core/usage.ts'
import { createProvider } from './providers/index.ts'
import { echoTool } from './tools/echo.ts'
import { builtinTools } from './tools/index.ts'

export type HarnessOptions = {
  config: Config
  cwd: string
  provider?: Provider // para tests: si no se pasa, se crea con config.provider
}

export class Harness {
  readonly config: Config
  readonly provider: Provider
  readonly model: ModelInfo
  readonly cwd: string
  readonly tools: ToolRegistry
  readonly agent: Agent
  readonly usage = new UsageTracker()
  readonly sessionId = newId()

  // Carga la configuración y crea el harness (lo que usan la CLI y la TUI)
  static async create(
    cwd: string,
    overrides: ConfigInput = {},
  ): Promise<Harness> {
    return new Harness({ config: await loadConfig(cwd, overrides), cwd })
  }

  constructor(opts: HarnessOptions) {
    this.config = opts.config
    this.cwd = opts.cwd
    this.provider = opts.provider ?? createProvider(this.config.provider)
    this.model = findModel(
      this.provider,
      this.config.model ?? this.provider.models()[0]!.id,
    )
    // Las variables de `env` de la config llegan así a los comandos de bash
    Object.assign(process.env, this.config.env)

    // echo solo hace falta para el guion por defecto del mock
    this.tools = new ToolRegistry(
      this.provider.id === 'mock'
        ? [...builtinTools(), echoTool]
        : builtinTools(),
    )
    this.agent = new Agent({
      provider: this.provider,
      model: this.model.id,
      tools: this.tools,
      system: 'Eres un asistente de programación.',
      cwd: this.cwd,
      sessionId: this.sessionId,
    })
  }

  // Lo que pasa cuando el usuario envía un mensaje
  async *submit(text: string, signal: AbortSignal): AsyncIterable<AgentEvent> {
    for await (const event of this.agent.run(text, signal)) {
      if (event.type === 'usage') this.usage.add(event.usage)
      yield event
    }
  }
}
````

### `src/headless.ts` (cambios)

````diff
@@ -6,12 +6,15 @@ import { Harness } from './harness.ts'
 
 export type HeadlessOptions = {
   prompt: string
-  provider: string
+  provider?: string
   model?: string
 }
 
 export async function runHeadless(opts: HeadlessOptions): Promise<void> {
-  const harness = new Harness({ provider: opts.provider, model: opts.model })
+  const harness = await Harness.create(process.cwd(), {
+    provider: opts.provider,
+    model: opts.model,
+  })
   const controller = new AbortController()
   process.once('SIGINT', () => controller.abort())
 
````

### `src/core/config.ts` (nuevo)

````ts
// Configuración por capas, de menor a mayor prioridad:
//   defaults → ~/.kyubi/config.json → .kyubi/config.json → .kyubi/config.local.json → flags
// config.local.json es para tus ajustes personales del proyecto (añádelo a .gitignore).
import { join } from 'node:path'
import { z } from 'zod'
import { kyubiHome, projectDir } from './paths.ts'

// Schema-first: el tipo Config se deriva del schema, no se escribe dos veces.
// `.prefault({})` hace que un objeto ausente se rellene con los defaults de sus campos.
export const ConfigSchema = z.object({
  provider: z.string().default('openai'),
  model: z.string().optional(),
  permissions: z
    .object({
      mode: z.enum(['default', 'acceptEdits', 'plan']).default('default'),
      allow: z.array(z.string()).default([]), // "bash(git *)", "edit(src/**)"
      ask: z.array(z.string()).default([]),
      deny: z.array(z.string()).default([]),
    })
    .prefault({}),
  hooks: z.record(z.string(), z.unknown()).default({}), // se refina en el paso 20
  mcpServers: z.record(z.string(), z.unknown()).default({}), // se refina en el paso 22
  env: z.record(z.string(), z.string()).default({}), // variables para los comandos
})

export type Config = z.infer<typeof ConfigSchema>
export type ConfigInput = z.input<typeof ConfigSchema>

export function configPaths(cwd: string) {
  return {
    user: join(kyubiHome(), 'config.json'),
    project: join(projectDir(cwd), 'config.json'),
    local: join(projectDir(cwd), 'config.local.json'),
  }
}

export async function loadConfig(
  cwd: string,
  overrides: ConfigInput = {},
): Promise<Config> {
  const paths = configPaths(cwd)
  let merged: Record<string, unknown> = {}
  for (const path of [paths.user, paths.project, paths.local]) {
    const layer = await readLayer(path)
    if (layer) merged = mergeConfig(merged, layer)
  }
  merged = mergeConfig(merged, overrides as Record<string, unknown>)
  return ConfigSchema.parse(merged)
}

// Lee y valida una capa. Cada capa se valida por separado para que el error
// diga en qué archivo está el problema.
async function readLayer(
  path: string,
): Promise<Record<string, unknown> | null> {
  const file = Bun.file(path)
  if (!(await file.exists())) return null
  let data: unknown
  try {
    data = await file.json()
  } catch (error) {
    throw new Error(`${path} no es JSON válido: ${error}`)
  }
  const result = ConfigSchema.safeParse(data)
  if (!result.success) {
    throw new Error(
      `Configuración inválida en ${path}:\n${z.prettifyError(result.error)}`,
    )
  }
  return data as Record<string, unknown>
}

// Merge profundo: los objetos se combinan, los arrays se suman (sin duplicados)
// y los valores simples de la capa más alta ganan.
export function mergeConfig(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const result = { ...base }
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue
    const current = result[key]
    if (Array.isArray(current) && Array.isArray(value)) {
      result[key] = [...new Set([...current, ...value])]
    } else if (isPlainObject(current) && isPlainObject(value)) {
      result[key] = mergeConfig(current, value)
    } else {
      result[key] = value
    }
  }
  return result
}

// Añade valores a un archivo de config (p.ej. una regla "permitir siempre", paso 10)
export async function updateConfigFile(
  path: string,
  patch: Record<string, unknown>,
): Promise<void> {
  const file = Bun.file(path)
  const current = (await file.exists()) ? await file.json() : {}
  await Bun.write(
    path,
    `${JSON.stringify(mergeConfig(current, patch), null, 2)}\n`,
  )
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
````

### `src/core/paths.ts` (archivo completo)

````ts
// Rutas de kyubi. KYUBI_HOME permite usar otra carpeta (los tests la usan
// para no tocar tu ~/.kyubi real).
import { homedir } from 'node:os'
import { join } from 'node:path'

export function kyubiHome(): string {
  return process.env.KYUBI_HOME ?? join(homedir(), '.kyubi')
}

// Raíz del proyecto: la del repo git si lo hay; si no, el propio cwd.
// Así .kyubi/ se encuentra aunque ejecutes kyubi desde una subcarpeta.
export function projectRoot(cwd: string): string {
  const git = Bun.spawnSync(['git', 'rev-parse', '--show-toplevel'], {
    cwd,
    stdout: 'pipe',
    stderr: 'ignore',
  })
  return git.exitCode === 0 ? git.stdout.toString().trim() : cwd
}

// Carpeta .kyubi del proyecto (agents/, commands/, skills/, config.json...)
export function projectDir(cwd: string): string {
  return join(projectRoot(cwd), '.kyubi')
}
````

### `src/core/config.test.ts` (nuevo)

````ts
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  configPaths,
  loadConfig,
  mergeConfig,
  updateConfigFile,
} from './config.ts'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kyubi-config-'))
  process.env.KYUBI_HOME = join(dir, 'home')
})
afterEach(async () => {
  delete process.env.KYUBI_HOME
  await rm(dir, { recursive: true, force: true })
})

test('sin archivos, devuelve los defaults', async () => {
  const config = await loadConfig(dir)
  expect(config.provider).toBe('openai')
  expect(config.permissions).toEqual({
    mode: 'default',
    allow: [],
    ask: [],
    deny: [],
  })
})

test('las capas se combinan: los arrays se suman y gana la más alta', async () => {
  const paths = configPaths(dir)
  await Bun.write(
    paths.user,
    JSON.stringify({ model: 'a', permissions: { allow: ['read'] } }),
  )
  await Bun.write(
    paths.project,
    JSON.stringify({ model: 'b', permissions: { allow: ['glob'] } }),
  )
  await Bun.write(
    paths.local,
    JSON.stringify({ permissions: { allow: ['read', 'bash(ls)'] } }),
  )
  const config = await loadConfig(dir)
  expect(config.model).toBe('b')
  expect(config.permissions.allow).toEqual(['read', 'glob', 'bash(ls)'])
})

test('los flags sobrescriben a los archivos', async () => {
  await Bun.write(configPaths(dir).user, JSON.stringify({ model: 'a' }))
  expect((await loadConfig(dir, { model: 'flag' })).model).toBe('flag')
  // undefined no pisa nada (un flag que no se ha pasado)
  expect((await loadConfig(dir, { model: undefined })).model).toBe('a')
})

test('un archivo inválido da un error con su ruta', async () => {
  const path = configPaths(dir).project
  await Bun.write(path, JSON.stringify({ permissions: { mode: 'yolo' } }))
  expect(loadConfig(dir)).rejects.toThrow(path)
})

test('mergeConfig y updateConfigFile', async () => {
  expect(mergeConfig({ a: { b: 1, c: [1] } }, { a: { c: [2] } })).toEqual({
    a: { b: 1, c: [1, 2] },
  })
  const path = join(dir, 'x.json')
  await updateConfigFile(path, { permissions: { allow: ['read'] } })
  await updateConfigFile(path, { permissions: { allow: ['bash(ls)'] } })
  expect(await Bun.file(path).json()).toEqual({
    permissions: { allow: ['read', 'bash(ls)'] },
  })
})
````

## Comprueba

```bash
bun test
echo '{"provider": "mock"}' > .kyubi/config.json   # (crea antes la carpeta .kyubi)
bun src/cli.ts -p "echo: config"
```

---

[← Paso 8](08-tools-reales.md) · [Índice](../ROADMAP.md) · [Paso 10 →](10-permisos.md)
