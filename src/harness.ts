// Aqui juntamos todas las piezas (provider, tools, agent...) y es lo único que
// usan la TUI y el modo headless. Si algo se puede hacer desde la TUI, se hace
// llamando a un métido de aquí, así que también funciona en headless

import {
  agentTool,
  agentToolRules,
  checkTools,
  builtinAgents,
  loadAgents,
} from './agents/index'
import type { AgentDefinition, AgentToolInput } from './agents/types'
import { builtinCommands } from './commands/builtin'
import { loadCustomCommands } from './commands/custom'
import { CommandRegistry, parseCommand } from './commands/index'
import type { Command } from './commands/types'
import {
  Agent,
  type AgentOptions,
  type Compacted,
  type AgentRunner,
} from './core/agent'
import { Channel } from './core/channel'
import {
  configPaths,
  loadConfig,
  type Config,
  type ConfigInput,
} from './core/config'
import { buildSystemPrompt, formatEnv, gatherEnv } from './core/context'
import { Mutex } from './core/mutex'
import {
  commitWorktree,
  createWorktree,
  currentWorktree,
  removeWorktree,
  type Worktree,
} from './core/worktree'
import { matchesRule, parseRule } from './core/permissions'
import type { AgentEvent, AgentEventBody } from './core/events'
import { Permissions, type PermissionMode } from './core/permissions'
import { findModel, type ModelInfo, type Provider } from './core/provider'
import { TaskStore } from './core/tasks'
import { ToolRegistry, errorMessage, type ToolContext } from './core/tools'
import { messageText, newId, type Message, type Usage } from './core/types'
import { UsageTracker } from './core/usage'
import { HookRunner } from './hooks/runner'
import { McpManager } from './mcp/manager'
import {
  ClaudeSdkAgent,
  PROVIDER_ID as CLAUDE_ID,
} from './providers/claude-sdk'
import { createProvider } from './providers'
import {
  loadSkills,
  skillCommands,
  skillTool,
  type SkillMeta,
} from './skills/index'
import {
  checkpointsAfter,
  restoreCheckpoints,
  type RewindMode,
} from './session/checkpoints'
import { splitPoint, summarize, summaryMessages } from './session/compaction'
import { cleanupSessions, generateTitle } from './session/manager'
import { SessionStore } from './session/store'
import { buildinTools } from './tools'
import { echoTool } from './tools/echo'
import { questionTool } from './tools/question'
import { taskTools } from './tools/tasks'
import { worktreeTools } from './tools/worktree'
import { webTools } from './tools/web'

type RunnerOptions = {
  provider: Provider // cada agente puede usar el suyo
  model: string
  tools: ToolRegistry
  system: string
  cwd: string
  sessionId: string
  messages?: Message[]
  sdkSessionId?: string
  agentId?: string
  parentAgentId?: string
  hooks?: HookRunner // los del un worktree
  protectedRoot?: string
  main: boolean // Agente principal (los subagentes no tienen recordatorios ni compaction)
}

export type HarnessOptions = {
  config: Config
  cwd: string
  provider?: Provider // id o una instancia (los tests pasan un MockProvider)
  system?: string // system prompt (create() lo construye con buildSystemPrompt)
  interactive?: boolean // false: nadie puede responder a las preguntas de permisos
  commands?: Command[] // comandos .md del usuario y del proyecto
  skills?: SkillMeta[]
  agents?: AgentDefinition[] // subagentes por defecto, los integrados
  session?: SessionStore // sesión retomada. Si no, se crea una nueva
  flags?: { model: boolean; mode: boolean } // qué se ha pedido en la CLI
  agent?: string // --agent: agente principal pedido en la CLI
}

export type CreateOption = {
  cwd: string
  overrides?: ConfigInput // flags de la CLI
  agent?: string // --agent
  interactive?: boolean
  resume?: string // id de la sesión, o 'latest' para la más reciente (--continue)
}

// El agente principal de siempre: sin prompt ni límites añadidos
const defaultAgent: AgentDefinition = {
  name: 'kyubi',
  description: 'El asistente de siempre',
  mode: 'primary',
  systemPrompt: '',
  source: 'builtin',
}

export class Harness {
  readonly config: Config
  readonly cwd: string
  system: string
  readonly hooks: HookRunner
  readonly mcp: McpManager
  readonly tools: ToolRegistry
  readonly permissions: Permissions
  readonly commands: CommandRegistry
  readonly usage = new UsageTracker()
  readonly tasks = new TaskStore()
  // Cambian con /model y /clear y /resume
  provider: Provider
  model: ModelInfo
  agent: AgentRunner
  session: SessionStore
  private lastMessageId: string | null = null
  // Worktree en el que se ha entrado durante la conversación
  private worktree: Worktree | undefined
  // Un único diálogo a la vez, aunque pregunten varios subagentes en paralelo
  private dialogs = new Mutex()
  private titlePending: Promise<void> | null = null

  // Carga la configuración y crea el harness (lo que usan la CLI y la TUI)
  static async create(opts: CreateOption): Promise<Harness> {
    const { cwd, overrides, interactive } = opts
    const config = await loadConfig(cwd, overrides)
    const system = await buildSystemPrompt(cwd)
    const commands = await loadCustomCommands(cwd)
    const skills = await loadSkills(cwd)
    const agents = await loadAgents(cwd)
    await cleanupSessions(cwd, config.sessions.retentionDays)
    let session: SessionStore | undefined
    if (opts.resume === 'latest') {
      session = (await SessionStore.latest(cwd)) ?? undefined
    } else if (opts.resume) {
      session = await SessionStore.find(cwd, opts.resume)
    }
    const harness = new Harness({
      config,
      cwd,
      interactive: opts.interactive,
      system,
      commands,
      skills,
      agents,
      session,
      agent: opts.agent,
      flags: {
        model: Boolean(overrides?.model || overrides?.provider),
        mode: Boolean(overrides?.permissions?.mode),
      },
    })
    await harness.connectMcp()
    await harness.sessionStart(session ? 'resume' : 'new')
    return harness
  }

  // Conecta los serviores MCP y registra sus tools
  async connectMcp(): Promise<void> {
    await this.mcp.connectAll()
    for (const tool of this.mcp.tools()) this.tools.register(tool)
  }

  async reconnectMcp(name: string): Promise<void> {
    this.tools.unregister((tool) => tool.name.startsWith(`mcp__${name}__`))
    await this.mcp.connect(name)
    for (const tool of this.mcp.tools()) {
      if (!this.tools.get(tool.name)) this.tools.register(tool)
    }
  }

  // Al salir: cerrar los servidores MCP y terminar de escribir la sesión
  async close(): Promise<void> {
    await this.mcp.close()
    await this.flush()
  }

  // SessionStart: lo que devuelvan los hooks se añade al system prompt
  async sessionStart(source: 'new' | 'resume'): Promise<void> {
    if (!this.hooks.has('SessionStart')) return
    const result = await this.hooks.run({ event: 'SessionStart', source })
    if (result.additionalContext) {
      this.system += `\n\n# Contexto de los hooks\n\n${result.additionalContext}`
      this.agent = this.createAgent(
        this.agent.messages,
        this.session.providerSession(CLAUDE_ID),
      )
    }
  }

  constructor(opts: HarnessOptions) {
    this.config = opts.config
    this.cwd = opts.cwd
    this.system = opts.system ?? 'Eres un asistente de programación.'
    this.provider = opts.provider ?? createProvider(this.config.provider)
    this.model = findModel(
      this.provider,
      this.config.model ?? this.provider.models()[0]!.id,
    )
    this.mcp = new McpManager(this.config.mcpServers, this.cwd)
    this.hooks = new HookRunner(
      this.config.hooks,
      this.cwd,
      () => this.session.id,
    )
    // Las variables de `env` de la config llegan así a los comandos de bash
    Object.assign(process.env, this.config.env)

    this.tools = new ToolRegistry([
      ...buildinTools(),
      ...webTools(),
      questionTool,
      ...taskTools(this.tasks),
      ...(opts.skills?.length ? [skillTool(opts.skills)] : []),
      // echo solo hace falta para el guion por defecto del mock
      ...(this.provider.id === 'mock' ? [echoTool] : []),
    ])
    this.permissions = new Permissions(
      this.config.permissions,
      configPaths(this.cwd).local,
      opts.interactive ?? true,
    )
    this.skills = opts.skills ?? []
    this.commands = new CommandRegistry([
      ...builtinCommands(),
      // Los comandos .md van después: si se llaman igual que una skill, ganan
      ...skillCommands(opts.skills ?? []),
      ...(opts.commands ?? []),
    ])
    this.session = opts.session ?? SessionStore.create(this.cwd)
    this.tasks.tasks = this.session.tasks()
    this.agent = this.createAgent(
      this.session.messages(),
      this.session.providerSession(CLAUDE_ID),
    )

    for (const tool of worktreeTools(
      (name) => this.enterWorktree(name),
      () => this.exitWorktree(),
    )) {
      this.tools.register(tool)
    }

    const agents = opts.agents ?? builtinAgents
    const primary = agents.filter(
      (agent) => agent.mode === 'primary' || agent.mode === 'all',
    )
    // kyubi es el de siempre, salvo que definas uno con ese nombre
    this.primaryAgents = primary.some((agent) => agent.name === 'kyubi')
      ? primary
      : [defaultAgent, ...primary]
    const subagents = agents.filter((agent) => agent.mode !== 'primary')
    this.subagents = subagents
    if (subagents.length) {
      this.tools.register(
        agentTool(subagents, (definition, input, ctx) =>
          this.runSubagent(definition, input, ctx),
        ),
      )
    }

    // --agent manda sobre el de la sesión, y este sobre defaultAgent.
    // Un kyubi.md propio vale sin pedirlo
    const initial =
      opts.agent ??
      this.session.agent ??
      this.config.defaultAgent ??
      (this.primaryAgents.includes(defaultAgent) ? undefined : 'kyubi')
    if (initial !== undefined) {
      this.switchAgent(initial)
      // Lo pedido en la línea de comandos manda sobre el agente
      if (opts.flags?.model) {
        this.provider = this.baseModel!.provider
        this.model = this.baseModel!.model
      }
      if (opts.flags?.mode) this.permissions.mode = this.baseMode!
      this.agent = this.createAgent(
        this.agent.messages,
        this.session.providerSession(CLAUDE_ID),
      )
    }
  }

  readonly primaryAgents: AgentDefinition[]
  private readonly subagents: AgentDefinition[]
  private profile?: AgentDefinition // agente principal elegido; undefined = el de siempre
  // Modelo y modo que tenías antes de que un agente impusiera los suyos
  private baseModel?: { provider: Provider; model: ModelInfo }
  private baseMode?: PermissionMode

  get agentName(): string {
    return this.profile?.name ?? 'kyubi'
  }

  // Cambia el agente principal. La conversación se conserva
  switchAgent(name: string): void {
    this.applyAgent(name)
    // En una sesión sin nada escrito no se anota: no se crean sesiones vacías
    if (this.session.leafId !== null) this.recordAgent()
  }

  private applyAgent(name: string): void {
    const next = this.primaryAgents.find((agent) => agent.name === name)
    if (!next)
      throw new Error(
        `No existe el agente "${name}". Disponibles: ${this.primaryAgents.map((a) => a.name).join(', ')}`,
      )
    const base =
      this.profile?.model && this.baseModel
        ? this.baseModel
        : { provider: this.provider, model: this.model }
    const mode =
      this.profile?.permissionMode && this.baseMode
        ? this.baseMode
        : this.permissions.mode
    // Primero lo que puede fallar (tools o provider mal escritos): o cambia todo o nada
    this.checkAgentTools(next)
    const { provider, model } = next.model
      ? this.resolveModel(next.model, base.provider)
      : base

    this.baseModel = base
    this.baseMode = mode
    this.profile = next === defaultAgent ? undefined : next
    this.provider = provider
    this.model = model
    this.permissions.mode = next.permissionMode ?? mode
    const queued = this.agent.takeQueued()
    this.agent = this.createAgent(this.agent.messages)
    for (const text of queued) this.agent.enqueue(text)
  }

  // Pasa al siguiente agente. Los que fallen se saltan y se devuelven sus errores
  cycleAgent(): string[] {
    const names = this.primaryAgents.map((agent) => agent.name)
    const at = names.indexOf(this.agentName)
    const errors: string[] = []
    for (let step = 1; step < names.length; step++) {
      try {
        this.switchAgent(names[(at + step) % names.length]!)
        break
      } catch (error) {
        errors.push(errorMessage(error))
      }
    }
    return errors
  }

  private checkAgentTools(agent: AgentDefinition): void {
    checkTools(
      agent,
      this.tools.list().map((tool) => tool.name),
      this.subagents.map((a) => a.name),
    )
  }

  // La sesión recuerda con qué agente se usa, también si es kyubi
  private recordAgent(): void {
    if (this.agentName === this.session.agent) return
    this.session.append({ type: 'meta', key: 'agent', value: this.agentName })
  }

  // "openai/gpt-5.2" o "gpt-5.2" (en el provider `current`)
  private resolveModel(spec: string, current: Provider) {
    const [providerId, modelId] = spec.includes('/')
      ? spec.split('/', 2)
      : [current.id, spec]
    const provider =
      providerId === current.id ? current : createProvider(providerId!)
    return {
      provider,
      model: findModel(provider, modelId || provider.models()[0]!.id),
    }
  }

  // La interfaz puede mostrar modales (la TUI). Sin ellos, los comandos imprimen texto
  picker = false
  readonly skills: SkillMeta[]

  // Carpeta en la que trabaja ajora el agente principal
  get workdir(): string {
    return this.worktree?.path ?? this.cwd
  }

  private hooksFor(cwd: string): HookRunner {
    return cwd === this.cwd ? this.hooks : this.hooks.at(cwd)
  }

  private async enterWorktree(name: string): Promise<string> {
    if (this.worktree || currentWorktree(this.cwd)) {
      throw new Error('Ya estás en un worktree')
    }
    this.worktree = await createWorktree(this.cwd, name)
    const { path, branch, main } = this.worktree
    this.agent.moveTo?.(path, main, this.hooksFor(path))
    return `Ahora trabajas en ${path} (rama ${branch}). Usa rutas relativas o de esta carpeta.`
  }

  private exitWorktree(): string {
    const worktree = this.worktree
    if (!worktree) throw new Error('No has entrado en ningún worktree')
    // Si el commit falla, lanza y seguimos dentro: no se pierde nada
    const { changed, stat } = commitWorktree(
      worktree,
      `kyubi: cambios de ${worktree.name}`,
    )
    this.worktree = undefined
    this.agent.moveTo?.(this.cwd, undefined, this.hooks)
    if (!changed) {
      return removeWorktree(worktree)
        ? `De vuelta en ${this.cwd}. El worktree no tenía cambios y se ha borrado.`
        : `De vuelta en ${this.cwd}. Sin cambios que commitear, pero ${worktree.path} tiene archivos ignorados: se conserva.`
    }
    return `De vuelta en ${this.cwd}. Los cambios siguen en la rama ${worktree.branch}:\n${stat}\nPara traerlos: git merge ${worktree.branch}`
  }

  // Ejecuta un subagente: contexto limpio, sus propias tools y su propia sesión.
  // Sus eventos se reenvían al agente padre (con parentAgentId) para que la UI los vea
  private async runSubagent(
    definition: AgentDefinition,
    input: AgentToolInput,
    ctx: ToolContext,
  ): Promise<string> {
    // Sin la tool `agent`: así un subagente no puede lanzar otros (recursividad infinita)
    const allowed = definition.tools?.map(parseRule)
    const tools = this.tools.filter(
      (tool) =>
        !['agent', 'enter_worktree', 'exit_worktree'].includes(tool.name) &&
        (!allowed || allowed.some((rule) => matchesRule(rule, tool.name))) &&
        // Un agente en modo plan tampoco escribe cuando se delega en él
        (definition.permissionMode !== 'plan' || tool.readOnly),
    )

    // Antes de crear nada: una tool o un provider mal escritos lanzan
    this.checkAgentTools(definition)
    const chosen = definition.model
      ? this.resolveModel(definition.model, this.provider)
      : { provider: this.provider, model: this.model }

    // Con isolation: 'worktree' (en la llamada o en la definición), el subagente
    // trabaja en su propia copia. Si no, donde esté el agente lo llama
    const worktree =
      (input.isolation ?? definition.isolation) === 'worktree'
        ? await createWorktree(ctx.cwd, `agent-${newId().slice(0, 8)}`)
        : undefined

    const cwd = worktree?.path ?? ctx.cwd

    const session = SessionStore.create(this.cwd, {
      parentSessionId: this.session.id,
      agent: definition.name,
    })

    session.append({ type: 'meta', key: 'title', value: input.description })

    const agent = this.newRunner({
      provider: chosen.provider,
      model: chosen.model.id,
      tools,
      system: `${definition.systemPrompt}\n\n${formatEnv(gatherEnv(cwd))}`,
      cwd,
      agentId: `${definition.name}-${newId().slice(0, 6)}`,
      parentAgentId: ctx.agentId,
      sessionId: session.id,
      // En un worktree, los hooks actúan sobre él y las tools no pueden escribir en el repo principal
      hooks: this.hooksFor(cwd),
      protectedRoot: worktree?.main ?? ctx.protectedRoot,
      main: false,
    })

    let turns = 0
    for await (const event of agent.run(input.prompt, ctx.signal)) {
      ctx.forward?.(event)
      if (event.type === 'message_added')
        session.append({ type: 'message', message: event.message })
      if (event.type === 'turn_start') turns = event.turn
    }
    await session.flush()

    const last = agent.messages.findLast(
      (message) => message.role === 'assistant',
    )

    let answer = last ? messageText(last).trim() : ''

    if (worktree) {
      try {
        const { changed, stat } = commitWorktree(
          worktree,
          `kyubi: ${input.description}`,
        )
        if (changed) {
          answer += `\n\nLos cambios están en la rama ${worktree.branch} (worktree ${worktree.path}):\n${stat}\nPara traerlos: git merge ${worktree.branch}`
        } else if (!removeWorktree(worktree)) {
          // Sin cambios se borra, salvo que tenga archivos ignorados propios
          answer += `\n\nEl worktree se conserva en ${worktree.path}: tiene archivos ignorados.`
        }
      } catch (error) {
        answer += `\n\nNo se pudo hacer commit, el worktree se conserva en ${worktree.path}.\n${errorMessage(error)}`
      }
    }

    if (ctx.signal.aborted) return `${answer}\n\n[subagente cancelado]`.trim()
    return `${answer || '(el subagente no devolvió texto)'}\n\n[subagente ${definition.name}: ${turns} turno/s, transcripción ${session.id.slice(0, 8)}]`
  }

  // Copia la conversación a una sesión nueva y sigue en ella
  fork(): void {
    const title = this.session.title
    // Es la misma conversación: sigue en el worktree en el que estaba
    const worktree = this.worktree
    // El agente es el actual, no el que hubiera anotado en la rama copiada
    this.loadSession(this.session.fork(), { keepAgent: true })
    this.recordAgent()
    if (worktree) {
      this.worktree = worktree
      const { path, main } = worktree
      this.agent.moveTo?.(path, main, this.hooksFor(path))
    }
    if (title) this.rename(`${title} (fork)`)
  }

  rename(title: string): void {
    this.recordAgent() // el título puede ser lo primero que se escribe
    this.session.append({ type: 'meta', key: 'title', value: title })
  }

  // Vuelve a antes del mensaje del usuario `messageId`.
  // - conversation: la rama activa pasa a ser ese punto (lo posterior queda en el archivo como rama muerta)
  // - code: restaura los archivos que se cambiaron desde el mensaje
  async rewind(
    messageId: string,
    mode: RewindMode,
  ): Promise<{ restored: string[]; text: string }> {
    const branch = this.session.branch()
    const target = branch.find((entry) => entry.id === messageId)
    if (target?.type !== 'message')
      throw new Error(`No existe el mensaje ${messageId}`)

    let restored: string[] = []
    if (mode !== 'conversation') {
      restored = await restoreCheckpoints(checkpointsAfter(branch, messageId))
    }
    if (mode !== 'code') {
      // La entrada `rewind` cuelga del punto anterior al mensaje: es la nueva `hoja`
      this.session.append({ type: 'rewind' }, target.parentId)
      this.tasks.tasks = this.session.tasks()
      this.agent = this.createAgent(this.session.messages())
    }
    return { restored, text: messageText(target.message) }
  }

  // Espera a que terminen las escrituras pendientes (titulo incluido)
  async flush(): Promise<void> {
    await this.titlePending
    await this.session.flush()
  }

  // La tool `agent` con solo los subagentes permitidos
  private agentToolFor(allowed: string[]) {
    return agentTool(
      this.subagents.filter((agent) => allowed.includes(agent.name)),
      (definition, input, ctx) => this.runSubagent(definition, input, ctx),
    )
  }

  // `sdkSessionId`: al retomar una sesión de Claude, la del lado del SDK
  private createAgent(messages: Message[], sdkSessionId?: string): AgentRunner {
    const rules = this.profile?.tools && agentToolRules(this.profile.tools)
    return this.newRunner({
      provider: this.provider,
      model: this.model.id,
      tools: rules
        ? this.tools.view(
            (tool) => rules.allows(tool.name),
            (tool) =>
              tool.name === 'agent' && rules.subagents
                ? this.agentToolFor(rules.subagents)
                : tool,
          )
        : this.tools,
      system: this.profile
        ? `${this.system}\n\n# Agente: ${this.profile.name}\n\n${this.profile.systemPrompt}`
        : this.system,
      cwd: this.workdir,
      sessionId: this.session.id,
      hooks: this.hooksFor(this.workdir),
      protectedRoot: this.worktree?.main,
      messages,
      sdkSessionId,
      main: true,
    })
  }

  // Crea el agente adecuado para el provider: nuestro loop o el delegado de Claude
  private newRunner(opts: RunnerOptions): AgentRunner {
    const shared = {
      permissions: this.permissions,
      hooks: opts.hooks ?? this.hooks,
      dialogs: this.dialogs,
    }

    // La compaction automática, solo en el principal
    const maybeCompact: AgentOptions['maybeCompact'] = opts.main
      ? (messages, lastUsage, signal) =>
          this.maybeCompact(messages, lastUsage, signal)
      : undefined

    if (opts.provider.id === CLAUDE_ID) {
      return new ClaudeSdkAgent({ ...opts, ...shared, maybeCompact })
    }

    return new Agent({
      ...opts,
      ...shared,
      // El recordatorio de tareas, solo en el principal
      reminder: opts.main ? () => this.tasks.reminder() : undefined,
      maybeCompact,
    })
  }

  // Mensaje escrito mientras el agente trabaja: se entrega al final del turno
  enqueue(text: string): void {
    this.agent.enqueue(text)
  }

  // default -> acceptEdits -> plan -> default (shift+tab en la TUI)
  cycleMode(): PermissionMode {
    const modes: PermissionMode[] = ['default', 'acceptEdits', 'plan']
    const next =
      modes[(modes.indexOf(this.permissions.mode) + 1) % modes.length]!
    this.permissions.mode = next
    return next
  }

  // "openai/gpt-5.2" cambia de provider y modelo. "gpt-5.2", solo de modelo
  // La conversación se conserva
  switchModel(spec: string): void {
    const { provider, model } = this.resolveModel(spec, this.provider)
    this.provider = provider
    this.model = model
    this.agent = this.createAgent(this.agent.messages)
  }

  // Conversación nueva
  clear(): void {
    this.loadSession(SessionStore.create(this.cwd))
  }

  // Cambia a otra sesión (nueva o retomada)
  loadSession(session: SessionStore, { keepAgent = false } = {}): void {
    // Antes de cargar: si el agente de la sesión ya no vale, no se cambia nada.
    // Sin anotar, para no escribir en la sesión que se deja
    const saved = keepAgent ? undefined : session.agent
    if (saved !== undefined && saved !== this.agentName) this.applyAgent(saved)
    this.worktree = undefined
    this.session = session
    this.tasks.tasks = session.tasks()
    this.usage.reset()
    this.agent = this.createAgent(
      session.messages(),
      session.providerSession(CLAUDE_ID),
    )
  }

  // Lo que pasa cuando el usuario envía un mensaje
  async *submit(text: string, signal: AbortSignal): AsyncIterable<AgentEvent> {
    const command = parseCommand(text)
    if (command && this.commands.get(command.name)) {
      const prompt = yield* this.runCommand(command.name, command.args)
      if (prompt === undefined) return
      text = prompt
    }

    // UserPromptSubmit: los hooks pueden bloquear el mensaje o añadirle contexto
    if (this.hooks.has('UserPromptSubmit')) {
      const result = await this.hooks.run({
        event: 'UserPromptSubmit',
        prompt: text,
      })
      for (const warning of result.warnings ?? [])
        yield this.notice(warning, 'error')
      if (result.decision === 'block') {
        yield this.notice(
          `Mensaje bloqueado por un hook: ${result.reason ?? ''}`,
          'error',
        )
        return
      }
      if (result.additionalContext) {
        text += `\n\n<hook>\n${result.additionalContext}\n</hook>`
      }
    }

    this.recordAgent()
    yield* this.runAgent(text, signal)

    // Stop: un hook puede pedir que el agente siga (una vezm para evibar bucles)
    if (this.hooks.has('Stop') && !signal.aborted) {
      const result = await this.hooks.run({ event: 'Stop' })
      if (result.decision === 'block' && result.reason) {
        yield* this.runAgent(result.reason, signal)
      }
    }
  }

  private async *runAgent(
    text: string,
    signal: AbortSignal,
  ): AsyncIterable<AgentEvent> {
    for await (const event of this.agent.run(text, signal)) {
      this.record(event)
      yield event
    }
  }

  private notice(text: string, level: 'info' | 'error' = 'info'): AgentEvent {
    return { type: 'notice', level, text, agentId: 'main' }
  }

  // Lo que hay que guardar en cada evento
  private record(event: AgentEvent): void {
    if (event.parentAgentId) return // los subagentes tienen su propia sesión
    switch (event.type) {
      case 'message_added':
        this.session.append({ type: 'message', message: event.message })
        this.lastMessageId = event.message.id
        if (event.message.role === 'assistant') this.ensureTitle()
        break
      case 'file_changed':
        // Asociado al mensaje del asistente que pidió el cambio
        this.session.append({
          type: 'checkpoint',
          messageId: this.lastMessageId ?? '',
          changes: [event.change],
        })
        break
      case 'usage':
        this.usage.add(event.usage)
        this.session.append({
          type: 'usage',
          usage: event.usage,
          model: this.model.id,
        })
        break
      case 'tasks_updated':
        this.session.append({ type: 'tasks', tasks: event.tasks })
        break
      case 'provider_session':
        this.session.append({
          type: 'meta',
          key: 'provider_session',
          value: { provider: event.provider, id: event.id },
        })
        break
      case 'compaction':
        this.session.append({
          type: 'compaction',
          summary: event.summary,
          summaryId: event.summaryId,
          firstKeptId: event.firstKeptId,
        })
        this.usage.reset()
        break
    }
  }

  // compaction automática: solo si está activada y se ha pasado del umbral
  private async maybeCompact(
    messages: Message[],
    lastUsage: Usage | undefined,
    signal: AbortSignal,
  ): Promise<Compacted | undefined> {
    const { auto, threshold } = this.config.compaction
    if (!auto || !lastUsage) return undefined
    const used = lastUsage.inputTokens + lastUsage.outputTokens
    if (used < this.model.contextWindow * threshold) return undefined
    return this.buildCompaction(messages, signal)
  }

  private async buildCompaction(
    messages: Message[],
    signal: AbortSignal,
    instructions?: string,
  ): Promise<Compacted | undefined> {
    const keepFrom = splitPoint(messages, this.config.compaction.keepLast)
    if (keepFrom === 0) return undefined // no hay nada que resumir
    const summary = await summarize(
      this.provider,
      this.model.id,
      messages.slice(0, keepFrom),
      signal,
      instructions,
    )
    const summaryId = newId()
    return {
      messages: [
        ...summaryMessages(summary, summaryId),
        ...messages.slice(keepFrom),
      ],
      summary,
      summaryId,
      firstKeptId: messages[keepFrom]?.id ?? null,
    }
  }

  // /compact: compactar ahora, con instrucciones opcionales
  async compact(instructions?: string): Promise<boolean> {
    const compacted = await this.buildCompaction(
      this.agent.messages,
      AbortSignal.timeout(180_000),
      instructions,
    )
    if (!compacted) return false
    const { summary, summaryId, firstKeptId } = compacted
    this.session.append({
      type: 'compaction',
      summary,
      summaryId,
      firstKeptId,
    })
    this.usage.reset()
    this.agent = this.createAgent(this.session.messages())
    return true
  }

  private ensureTitle(): void {
    if (this.session.title || this.titlePending) return
    const first = this.session.messages().find((m) => m.role === 'user')
    if (!first) return
    const session = this.session
    this.titlePending = generateTitle(
      this.provider,
      this.model.id,
      messageText(first),
    ).then((title) => {
      if (!session.title)
        session.append({ type: 'meta', key: 'title', value: title })
      this.titlePending = null
    })
  }

  // Ejecuta un comando. Su salida llega como eventos `notice`.
  // Devuelve el prompt a enviar al agente si el comando lo pide.
  private async *runCommand(
    name: string,
    args: string,
  ): AsyncGenerator<AgentEvent, string | undefined> {
    const channel = new Channel<AgentEvent>()
    const emit = (body: AgentEventBody) =>
      channel.push({ ...body, agentId: 'main' })
    let prompt: string | undefined
    let shown = this.agent
    // /clear, /resume...: si cambió el agente, la TUI se redibuja. Va antes del
    // siguiente aviso, para que el redibujado no lo borre
    const redraw = () => {
      if (this.agent === shown) return
      shown = this.agent
      emit({ type: 'session_loaded', messages: this.agent.messages })
    }

    this.commands
      .get(name)!
      .run({
        args,
        harness: this,
        print: (text, level = 'info') => {
          redraw()
          emit({ type: 'notice', level, text })
        },
        prefill: (text) => emit({ type: 'prefill', text }),
        select: (title, options) => {
          if (!this.permissions.interactive) return Promise.resolve(null)
          const { promise, resolve } = Promise.withResolvers<number | null>()
          emit({
            type: 'select_request',
            request: { requestId: newId(), title, options, respond: resolve },
          })
          return promise
        },
      })
      .then((result) => {
        redraw()
        if (result.type === 'prompt') prompt = result.prompt
      })
      .catch((error) =>
        emit({ type: 'notice', level: 'error', text: errorMessage(error) }),
      )
      .finally(() => channel.close())

    yield* channel
    return prompt
  }
}
