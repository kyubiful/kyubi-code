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
//   isolation: worktree
//   ---
//   Eres un revisor de código..
import { join } from 'node:path'
import { z } from 'zod'
import { readMarkdownDir } from '../core/frontmatter'
import { kyubiHome, projectRoot } from '../core/paths'
import { defineTool, type ToolContext } from '../core/tools'
import type { AgentDefinition, AgentToolInput } from './types'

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
      'Agente de propósito general con las mismas tools que tú (salvo subagentes). Úsalo para subtareas independientes que se puedan hacer en paralelo.',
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
    {
      dir: join(projectRoot(cwd), '.kyubi/agents'),
      source: 'project' as const,
    },
  ]

  for (const { dir, source } of sources) {
    for (const file of await readMarkdownDir(dir)) {
      const { data, body } = file.frontmatter
      const name = String(data.name ?? file.name)
      // Un valor mal escrito no puede dejar al agente sin aislar en silencio
      if (data.isolation && data.isolation !== 'worktree')
        throw new Error(`Agente ${name}: isolation solo admite "worktree"`)
      agents.set(name, {
        name,
        description: String(data.description ?? ''),
        tools: parseTools(data.tools),
        model: data.model ? String(data.model) : undefined,
        systemPrompt: body.trim(),
        isolation: data.isolation === 'worktree' ? 'worktree' : undefined,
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
- Su respuesta no la ve el usuario: resúmela tú si es relevante.
Tipos disponibles:
${list}`,
    schema: z.object({
      type: z.string().describe('Tipo de subagente'),
      description: z.string().describe('Qué va a hacer, en 3-5 palabras'),
      prompt: z
        .string()
        .describe('La tarea completa, con todo el contexto necesario'),
      isolation: z
        .enum(['worktree'])
        .optional()
        .describe(
          'worktree: trabaja en una copia aislada del repo. Úsala SOLO si el usuario pide worktrees',
        ),
    }),
    // El subagente no toca nada por sí mismo: sus tools pasan por los permisos.
    // Marcala como solo lectura permite lanzar varios en paralelo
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
