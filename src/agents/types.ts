export type AgentDefinition = {
  name: string // "explore"
  description: string // el modelo principal decide con esto cuándo delegar
  tools?: string[] // undefined = todas menos `agent`. Admite comodines ("mcp__github__*")
  model?: string // undefined = el mismo que el agente principal
  systemPrompt: string // el cuerpo del .md
  isolation?: 'worktree' // siempre en su propio worktree
  source: 'builtin' | 'user' | 'project'
}

export type AgentToolInput = {
  type: string // nombre del AgentDefinition
  prompt: string // el subagente no ve la conversación: el prompt tiene que ser autosuficiente
  description: string // 3-5 palabras para la UI
  isolation?: 'worktree' // trabaja en un git worktree aparte
}
