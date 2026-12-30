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
import {
  matchesRule,
  parseRule,
  permissionModes,
  type PermissionMode,
} from '../core/permissions'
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

const agentKeys = [
  'name',
  'description',
  'mode',
  'model',
  'tools',
  'permissionMode',
  'isolation',
  'color',
]

type AgentMode = NonNullable<AgentDefinition['mode']>
const agentModes: AgentMode[] = ['subagent', 'primary', 'all']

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
    for (const file of await readMarkdownDir(dir, '*.md', { strict: true })) {
      const { data, body } = file.frontmatter
      const name = String(data.name ?? file.name)
      // Un valor mal escrito no puede dejar al agente sin aislar en silencio
      if (data.isolation && data.isolation !== 'worktree')
        throw new Error(`Agente ${name}: isolation solo admite "worktree"`)
      // Una clave mal escrita (Tools) o de otra herramienta (disallowedTools)
      // dejaría al agente sin ese límite
      const unknown = Object.keys(data).filter(
        (key) => !agentKeys.includes(key),
      )
      if (unknown.length)
        throw new Error(
          `Agente ${name}: claves no admitidas: ${unknown.join(', ')}. Valen: ${agentKeys.join(', ')}`,
        )
      const mode = data.mode ?? 'subagent'
      if (!agentModes.includes(mode as AgentMode))
        throw new Error(`Agente ${name}: mode admite ${agentModes.join(', ')}`)
      const permissionMode = data.permissionMode as PermissionMode | undefined
      if (
        permissionMode !== undefined &&
        !permissionModes.includes(permissionMode)
      )
        throw new Error(
          `Agente ${name}: permissionMode admite ${permissionModes.join(', ')}`,
        )
      if (permissionMode && mode === 'subagent')
        throw new Error(
          `Agente ${name}: permissionMode solo vale con mode primary o all`,
        )
      agents.set(name, {
        // Sin indicar, es un subagente
        mode: data.mode as AgentMode | undefined,
        permissionMode,
        name,
        description: String(data.description ?? ''),
        tools: parseTools(data.tools, name),
        model: data.model ? String(data.model) : undefined,
        systemPrompt: body.trim(),
        isolation: data.isolation === 'worktree' ? 'worktree' : undefined,
        source,
      })
    }
  }
  return [...agents.values()]
}

// `tools` puede venir como lista YAML o como "read, grep, glob". Cualquier otra
// cosa es un error: si se ignorase, el agente tendría todas las tools
function parseTools(value: unknown, agent: string): string[] | undefined {
  if (value === undefined) return undefined
  if (Array.isArray(value)) return value.map(String)
  if (typeof value === 'string')
    return value
      .split(/,(?![^()]*\))/) // las comas de agent(a, b) no separan
      .map((tool) => tool.trim())
      .filter(Boolean)
  throw new Error(
    `Agente ${agent}: tools debe ser una lista, como [read, grep]`,
  )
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

// Qué deja usar la lista `tools` de un agente. "agent(explore)" limita a qué
// subagentes puede delegar; "agent", a cualquiera
export function agentToolRules(tools: string[]) {
  const rules = tools.map(parseRule)
  const delegations = rules.filter((rule) =>
    matchesRule({ tool: rule.tool }, 'agent'),
  )
  return {
    allows: (name: string) =>
      rules.some((rule) => matchesRule({ tool: rule.tool }, name)),
    // undefined = cualquier subagente
    subagents: delegations.some((rule) => rule.pattern === undefined)
      ? undefined
      : delegations.flatMap((rule) =>
          rule.pattern!.split(',').map((name) => name.trim()),
        ),
  }
}

// Solo existen a veces: con skills, con BRAVE_API_KEY, con subagentes o con el mock
const optionalTools = ['skill', 'websearch', 'agent', 'echo']

// Una tool mal escrita dejaría al agente sin ella sin avisar: mejor un error
export function checkTools(
  agent: AgentDefinition,
  toolNames: string[],
  subagentNames: string[],
): void {
  const invalid = (agent.tools ?? []).filter((entry) => {
    const { tool, pattern } = parseRule(entry)
    if (pattern !== undefined)
      return (
        tool !== 'agent' ||
        !pattern.split(',').every((name) => subagentNames.includes(name.trim()))
      )
    // Las de MCP pueden no estar conectadas todavía
    if (tool.startsWith('mcp__') || /^mcp.*\*/.test(tool)) return false
    if (optionalTools.includes(tool)) return false
    return !toolNames.some((name) => matchesRule({ tool }, name))
  })
  if (invalid.length)
    throw new Error(
      `Agente ${agent.name}: tools no válidas: ${invalid.join(', ')}. Disponibles: ${toolNames.join(', ')}; subagentes: ${subagentNames.join(', ')}`,
    )
}
