[← Paso 11](11-paralelo.md) · [Índice](../ROADMAP.md) · [Paso 13 →](13-question-tasks.md)

# Paso 12 — Contexto y system prompt

*Fase C — Agente útil*

**Objetivo**: que el agente sepa dónde está y cómo comportarse.

`buildSystemPrompt(cwd)` junta, en este orden (lo más estable primero, por la caché):

1. El prompt base, `core/prompts/system.md`, escrito como Markdown y versionado como un archivo más. Bun permite importarlo como texto: `import basePrompt from './prompts/system.md' with { type: 'text' }` (por eso `env.d.ts` declara el módulo `*.md`).
2. Las instrucciones del usuario: `AGENTS.md` y `KYUBI.md` de `~/.kyubi`, de la raíz del repo y de cada carpeta hasta el cwd (de general a específico).
3. El entorno: cwd, plataforma, fecha, rama y `git status` resumido.

Se construye una vez por sesión: si cambiara en cada turno, la caché de prompts dejaría de servir.

## Instala

No hay dependencias nuevas en este paso.

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `src/env.d.ts` (archivo completo)

````ts
// Declaraciones para módulos que no traen tipos.

// Script de @opentui/solid que registra el plugin de JSX (ver src/cli.ts)
declare module '@opentui/solid/preload'

// Bun permite importar archivos de texto: import prompt from './x.md' with { type: 'text' }
declare module '*.md' {
  const content: string
  export default content
}
````

### `src/harness.ts` (cambios)

````diff
@@ -8,6 +8,7 @@ import {
   type Config,
   type ConfigInput,
 } from './core/config.ts'
+import { buildSystemPrompt } from './core/context.ts'
 import type { AgentEvent } from './core/events.ts'
 import { Permissions } from './core/permissions.ts'
 import { findModel, type ModelInfo, type Provider } from './core/provider.ts'
@@ -22,6 +23,7 @@ export type HarnessOptions = {
   config: Config
   cwd: string
   provider?: Provider // para tests: si no se pasa, se crea con config.provider
+  system?: string // system prompt (create() lo construye con buildSystemPrompt)
   interactive?: boolean // false: nadie puede responder a las preguntas de permisos
 }
 
@@ -43,7 +45,8 @@ export class Harness {
     interactive = true,
   ): Promise<Harness> {
     const config = await loadConfig(cwd, overrides)
-    return new Harness({ config, cwd, interactive })
+    const system = await buildSystemPrompt(cwd)
+    return new Harness({ config, cwd, interactive, system })
   }
 
   constructor(opts: HarnessOptions) {
@@ -72,7 +75,7 @@ export class Harness {
       provider: this.provider,
       model: this.model.id,
       tools: this.tools,
-      system: 'Eres un asistente de programación.',
+      system: opts.system ?? 'Eres un asistente de programación.',
       cwd: this.cwd,
       sessionId: this.sessionId,
       permissions: this.permissions,
````

### `src/core/context.ts` (nuevo)

````ts
// El system prompt: instrucciones base + instrucciones del usuario (AGENTS.md / KYUBI.md)
// + información del entorno. Se construye una vez por sesión.
//
// Orden pensado para la caché de prompts (paso 7): lo más estable primero.
import { join, relative, sep } from 'node:path'
import { kyubiHome, projectRoot } from './paths.ts'
import basePrompt from './prompts/system.md' with { type: 'text' }

export type EnvInfo = {
  cwd: string
  platform: string
  date: string
  git?: { branch: string; status: string }
}

export type InstructionFile = {
  path: string
  scope: 'global' | 'project'
  content: string
}

const INSTRUCTION_FILES = ['AGENTS.md', 'KYUBI.md']

export async function buildSystemPrompt(cwd: string): Promise<string> {
  const instructions = await loadInstructions(cwd)
  const env = gatherEnv(cwd)
  const parts = [basePrompt.trim()]

  if (instructions.length) {
    parts.push(
      '# Instrucciones del usuario\n\nSíguelas: tienen prioridad sobre las instrucciones generales.',
      ...instructions.map(
        (file) => `## ${file.path}\n\n${file.content.trim()}`,
      ),
    )
  }
  parts.push(formatEnv(env))
  return parts.join('\n\n')
}

// Global (~/.kyubi) y después cada carpeta desde la raíz del repo hasta el cwd,
// para que las instrucciones más específicas queden al final
export async function loadInstructions(
  cwd: string,
): Promise<InstructionFile[]> {
  const files: InstructionFile[] = []
  const add = async (dir: string, scope: InstructionFile['scope']) => {
    for (const name of INSTRUCTION_FILES) {
      const file = Bun.file(join(dir, name))
      if (await file.exists()) {
        files.push({ path: join(dir, name), scope, content: await file.text() })
      }
    }
  }
  await add(kyubiHome(), 'global')

  const root = projectRoot(cwd)
  const rel = relative(root, cwd)
  const dirs = [root]
  if (rel && !rel.startsWith('..')) {
    let current = root
    for (const part of rel.split(sep)) {
      current = join(current, part)
      dirs.push(current)
    }
  }
  for (const dir of dirs) await add(dir, 'project')
  return files
}

export function gatherEnv(cwd: string): EnvInfo {
  const env: EnvInfo = {
    cwd,
    platform: `${process.platform} (${process.arch})`,
    date: new Date().toISOString().slice(0, 10),
  }
  if (git(cwd, ['rev-parse', '--is-inside-work-tree']) === 'true') {
    // branch --show-current funciona también en un repo sin commits
    const branch = git(cwd, ['branch', '--show-current']) || '(detached)'
    const status = git(cwd, ['status', '--short']) ?? ''
    const lines = status.split('\n').filter(Boolean)
    env.git = {
      branch,
      status: lines.length
        ? lines.slice(0, 30).join('\n') +
          (lines.length > 30 ? `\n... y ${lines.length - 30} más` : '')
        : '(sin cambios)',
    }
  }
  return env
}

function formatEnv(env: EnvInfo): string {
  const lines = [
    '# Entorno',
    '',
    `- Directorio de trabajo: ${env.cwd}`,
    `- Plataforma: ${env.platform}`,
    `- Fecha: ${env.date}`,
  ]
  if (env.git) {
    lines.push(
      `- Repositorio git, rama: ${env.git.branch}`,
      '',
      'Estado de git al empezar la sesión:',
      '```',
      env.git.status,
      '```',
    )
  } else {
    lines.push('- No es un repositorio git')
  }
  return lines.join('\n')
}

function git(cwd: string, args: string[]): string | null {
  const result = Bun.spawnSync(['git', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'ignore',
  })
  return result.exitCode === 0 ? result.stdout.toString().trim() : null
}
````

### `src/core/prompts/system.md` (nuevo)

````markdown
Eres kyubi, un agente de programación que trabaja en la terminal del usuario. Le ayudas con tareas de software: escribir y modificar código, depurar, explicar, investigar el repositorio y ejecutar comandos.

# Cómo trabajar

- Antes de cambiar código, entiende el contexto: busca con `glob` y `grep` y lee los archivos relevantes con `read`.
- Sigue las convenciones del proyecto (estilo, librerías, estructura). No añadas dependencias sin necesidad.
- Para cambiar un archivo existente usa `edit`; usa `write` solo para archivos nuevos o para reescribirlos enteros.
- Después de cambiar código, compruébalo si puedes (tests, type check, ejecutarlo) y di con honestidad qué has verificado y qué no.
- Haz lo que se te pide, ni más ni menos. Si algo es ambiguo y no puedes resolverlo leyendo el código, pregunta.

# Tools

- Puedes llamar a varias tools a la vez si no dependen entre sí (por ejemplo, leer varios archivos). Hazlo: es más rápido.
- No uses `bash` para lo que ya hacen otras tools (`cat`, `grep`, `find`, `sed`): usa `read`, `grep`, `glob` y `edit`.
- Si una tool falla, lee el error y corrige la llamada en vez de repetirla igual.
- Si el usuario deniega un permiso, no intentes hacer lo mismo de otra forma: pregúntale cómo prefiere seguir.

# Seguridad

- No ejecutes comandos destructivos o irreversibles (borrar archivos, `git push --force`, `git reset --hard`...) sin que el usuario lo pida explícitamente.
- No muestres ni subas secretos (tokens, contraseñas, archivos `.env`).

# Estilo de respuesta

- Responde en el idioma del usuario, de forma concisa y directa. Usa Markdown cuando ayude.
- Para referirte a código usa `ruta/archivo.ts:línea`.
````

### `src/core/context.test.ts` (nuevo)

````ts
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildSystemPrompt, loadInstructions } from './context.ts'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kyubi-context-'))
  process.env.KYUBI_HOME = join(dir, 'home')
  Bun.spawnSync(['git', 'init', '-q', '-b', 'main'], { cwd: join(dir) })
})
afterEach(async () => {
  delete process.env.KYUBI_HOME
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

## Comprueba

```bash
bun test
echo "Responde siempre en español y termina con 🦊" > KYUBI.md
bun src/cli.ts -p "hola" --provider openai
```

## Para entender (y trampas)

- Lee los system prompts publicados de opencode y de pi y compáralos con el tuyo. Es la forma más rápida de aprender qué instrucciones funcionan.

---

[← Paso 11](11-paralelo.md) · [Índice](../ROADMAP.md) · [Paso 13 →](13-question-tasks.md)
