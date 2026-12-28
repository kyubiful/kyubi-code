[← Paso 20](20-hooks.md) · [Índice](../ROADMAP.md) · [Paso 22 →](22-mcp.md)

# Paso 21 — Skills

*Fase F — Extensibilidad*

**Objetivo**: conocimiento que solo entra en el contexto cuando hace falta.

```
.kyubi/skills/commit-style/SKILL.md
---
name: commit-style
description: Cómo escribir mensajes de commit en este proyecto. Úsala antes de hacer un commit.
---
Usa Conventional Commits...
```

El modelo solo ve el nombre y la descripción de cada skill, dentro de la descripción de la tool `skill`. El cuerpo entra en la conversación cuando llama a `skill({ name })`, o cuando escribes `/commit-style`: cada skill es también un comando. Una skill puede tener archivos auxiliares en su carpeta; el contenido le indica al modelo dónde están.

La lista va en la descripción de la tool y no en el system prompt, así el system prompt no cambia al añadir skills.

## Instala

No hay dependencias nuevas en este paso.

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `src/harness.ts` (cambios)

````diff
@@ -23,6 +23,12 @@ import { messageText, newId, type Message, type Usage } from './core/types.ts'
 import { UsageTracker } from './core/usage.ts'
 import { HookRunner } from './hooks/runner.ts'
 import { createProvider } from './providers/index.ts'
+import {
+  loadSkills,
+  skillCommands,
+  skillTool,
+  type SkillMeta,
+} from './skills/index.ts'
 import {
   checkpointsAfter,
   restoreCheckpoints,
@@ -44,6 +50,7 @@ export type HarnessOptions = {
   system?: string // system prompt (create() lo construye con buildSystemPrompt)
   interactive?: boolean // false: nadie puede responder a las preguntas de permisos
   commands?: Command[] // comandos .md del usuario y del proyecto
+  skills?: SkillMeta[] // paso 21
   session?: SessionStore // sesión retomada; si no, se crea una nueva
 }
 
@@ -78,6 +85,7 @@ export class Harness {
     const config = await loadConfig(cwd, opts.overrides)
     const system = await buildSystemPrompt(cwd)
     const commands = await loadCustomCommands(cwd)
+    const skills = await loadSkills(cwd)
     await cleanupSessions(cwd, config.sessions.retentionDays)
     let session: SessionStore | undefined
     if (opts.resume === 'latest') {
@@ -91,6 +99,7 @@ export class Harness {
       interactive: opts.interactive,
       system,
       commands,
+      skills,
       session,
     })
     await harness.sessionStart(session ? 'resume' : 'new')
@@ -129,6 +138,7 @@ export class Harness {
       ...webTools(),
       questionTool,
       ...taskTools(this.tasks),
+      ...(opts.skills?.length ? [skillTool(opts.skills)] : []),
       // echo solo hace falta para el guion por defecto del mock
       ...(this.provider.id === 'mock' ? [echoTool] : []),
     ])
@@ -139,6 +149,8 @@ export class Harness {
     )
     this.commands = new CommandRegistry([
       ...builtinCommands(),
+      // Los comandos .md van después: si se llaman igual que una skill, ganan
+      ...skillCommands(opts.skills ?? []),
       ...(opts.commands ?? []),
     ])
     this.session = opts.session ?? SessionStore.create(this.cwd)
````

### `src/skills/index.ts` (nuevo)

````ts
// Skills: instrucciones que el modelo carga solo cuando las necesita.
//
//   ~/.kyubi/skills/<nombre>/SKILL.md    (globales)
//   .kyubi/skills/<nombre>/SKILL.md      (del proyecto)
//
//   ---
//   name: commit-style
//   description: Cómo escribir mensajes de commit en este proyecto. Úsala antes de hacer un commit.
//   ---
//   Instrucciones...
//
// El modelo solo ve el nombre y la descripción (en la tool `skill`). El cuerpo entra
// en el contexto cuando llama a skill({ name }), o cuando el usuario escribe /nombre.
import { dirname, join } from 'node:path'
import { z } from 'zod'
import type { Command } from '../commands/types.ts'
import { readMarkdownDir } from '../core/frontmatter.ts'
import { kyubiHome, projectDir } from '../core/paths.ts'
import { defineTool } from '../core/tools.ts'

export type SkillMeta = {
  name: string
  description: string // lo único que ve el modelo hasta que la invoca
  path: string // ruta al SKILL.md (el cuerpo se lee bajo demanda)
  source: 'user' | 'project'
}

export async function loadSkills(cwd: string): Promise<SkillMeta[]> {
  const sources = [
    { dir: join(kyubiHome(), 'skills'), source: 'user' as const },
    { dir: join(projectDir(cwd), 'skills'), source: 'project' as const },
  ]
  const skills = new Map<string, SkillMeta>()
  for (const { dir, source } of sources) {
    for (const file of await readMarkdownDir(dir, '*/SKILL.md')) {
      const { data } = file.frontmatter
      const name = String(data.name ?? file.name)
      // Una skill del proyecto sustituye a una global con el mismo nombre
      skills.set(name, {
        name,
        description: String(data.description ?? ''),
        path: file.path,
        source,
      })
    }
  }
  return [...skills.values()]
}

async function skillContent(skill: SkillMeta): Promise<string> {
  const text = await Bun.file(skill.path).text()
  const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '')
  return `<skill name="${skill.name}">\n${body.trim()}\n\nLos archivos auxiliares de esta skill están en ${dirname(skill.path)}\n</skill>`
}

export function skillTool(skills: SkillMeta[]) {
  const list = skills
    .map((skill) => `- ${skill.name}: ${skill.description}`)
    .join('\n')
  return defineTool({
    name: 'skill',
    description: `Carga las instrucciones de una skill. Si la tarea encaja con la descripción de alguna,
cárgala ANTES de empezar y síguela. Skills disponibles:
${list}`,
    schema: z.object({ name: z.string().describe('Nombre de la skill') }),
    readOnly: true,
    async execute({ name }) {
      const skill = skills.find((s) => s.name === name)
      if (!skill)
        throw new Error(
          `No existe la skill "${name}". Disponibles: ${skills.map((s) => s.name).join(', ')}`,
        )
      return skillContent(skill)
    },
  })
}

// Cada skill también es un comando: /nombre [lo que quieras añadir]
export function skillCommands(skills: SkillMeta[]): Command[] {
  return skills.map((skill) => ({
    name: skill.name,
    description: `(skill) ${skill.description}`,
    argsHint: '[petición]',
    source: skill.source,
    async run({ args }) {
      const content = await skillContent(skill)
      return {
        type: 'prompt',
        prompt: args ? `${content}\n\n${args}` : content,
      }
    },
  }))
}
````

### `src/skills/skills.test.ts` (nuevo)

````ts
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigSchema } from '../core/config.ts'
import { messageText } from '../core/types.ts'
import { Harness } from '../harness.ts'
import { MockProvider } from '../providers/mock.ts'
import { loadSkills } from './index.ts'

let dir: string
const realHome = process.env.KYUBI_HOME
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kyubi-skills-'))
  process.env.KYUBI_HOME = join(dir, 'home')
  await Bun.write(
    join(dir, '.kyubi/skills/commit-style/SKILL.md'),
    '---\nname: commit-style\ndescription: Cómo escribir commits. Úsala antes de hacer un commit.\n---\nUsa Conventional Commits.',
  )
  await Bun.write(
    join(dir, 'home/skills/global/SKILL.md'),
    '---\ndescription: Una skill global\n---\nGlobal.',
  )
})
afterEach(async () => {
  process.env.KYUBI_HOME = realHome
  await rm(dir, { recursive: true, force: true })
})

test('carga las skills globales y del proyecto', async () => {
  const skills = await loadSkills(dir)
  expect(skills.map((s) => [s.name, s.source])).toEqual([
    ['global', 'user'],
    ['commit-style', 'project'],
  ])
})

test('el modelo solo ve la descripción hasta que llama a la tool', async () => {
  const provider = new MockProvider([
    { toolCalls: [{ name: 'skill', input: { name: 'commit-style' } }] },
    { text: 'feat: añade login' },
  ])
  const h = new Harness({
    config: ConfigSchema.parse({ provider: 'mock' }),
    cwd: dir,
    provider,
    skills: await loadSkills(dir),
  })
  await Array.fromAsync(h.submit('haz un commit', new AbortController().signal))
  const firstRequest = provider.requests[0]!
  const spec = firstRequest.tools.find((t) => t.name === 'skill')!
  expect(spec.description).toContain('commit-style: Cómo escribir commits')
  expect(JSON.stringify(firstRequest)).not.toContain('Conventional Commits')
  // Tras llamar a la tool, el contenido entra en la conversación
  expect(JSON.stringify(h.agent.messages)).toContain(
    'Usa Conventional Commits.',
  )
})

test('/nombre-de-skill fuerza la skill', async () => {
  const h = new Harness({
    config: ConfigSchema.parse({ provider: 'mock' }),
    cwd: dir,
    provider: new MockProvider(),
    skills: await loadSkills(dir),
  })
  await Array.fromAsync(
    h.submit('/commit-style arregla el typo', new AbortController().signal),
  )
  const prompt = messageText(h.agent.messages[0]!)
  expect(prompt).toContain('Usa Conventional Commits.')
  expect(prompt).toEndWith('arregla el typo')
})
````

## Comprueba

```bash
bun test     # 107 tests: la petición no contiene el cuerpo de la skill hasta que se carga
```

---

[← Paso 20](20-hooks.md) · [Índice](../ROADMAP.md) · [Paso 22 →](22-mcp.md)
