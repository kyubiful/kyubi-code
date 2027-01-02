// Claude con tu suscripción (Pro/Max) a través del Claude Agent SDK.
//
// Los términos de Anthropic no permiten usar el token OAuth de la suscripción desde
// harnesses de terceros llamando a la API directamente. El Agent SDK sí: lanza
// Claude Code por debajo con tu login (`claude login`). La diferencia importante es
// que el loop lo ejecuta el SDK, no nosotros. Por eso aquí hay dos piezas:
//
// - ClaudeSdkProvider: un Provider "de un solo turno" (sin tools) para lo que no
//   necesita loop: títulos de sesión y resúmenes de compaction.
// - ClaudeSdkAgent: un AgentRunner que delega el loop en el SDK. Le damos NUESTRAS
//   tools mediante un servidor MCP en proceso y desactivamos las suyas; los permisos,
//   hooks y eventos pasan por el mismo ToolRunner que usa nuestro loop.
import { cachedModels } from '../core/model-cache.ts'
import {
  createSdkMcpServer,
  query,
  type Options,
  type SDKMessage,
} from '@anthropic-ai/claude-agent-sdk'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import type { AgentOptions, AgentRunner } from '../core/agent'
import { Channel } from '../core/channel'
import type { AgentEvent, AgentEventBody } from '../core/events'
import type { HookRunner } from '../hooks/runner'
import { Mutex } from '../core/mutex'
import type { Permissions } from '../core/permissions'
import type {
  ModelInfo,
  Provider,
  ProviderEvent,
  StopReason,
  StreamRequest,
} from '../core/provider'
import { ToolRunner, type Emit, type ToolOutput } from '../core/tool-runner'
import { errorMessage, type ToolRegistry } from '../core/tools'
import {
  newId,
  userMessage,
  type ContentBlock,
  type Message,
  type Usage,
} from '../core/types'

export const PROVIDER_ID = 'claude'
type DoneEvent = Extract<AgentEventBody, { type: 'done' }>
const SERVER_NAME = 'kyubi' // nuestras tools llegan al modelo como mcp__kyubi__<tool>
const PREFIX = `mcp__${SERVER_NAME}__`

// El SDK acepta alias que siempre apuntan al modelo más reciente de cada familia
const MODELS: ModelInfo[] = [
  {
    id: 'sonnet',
    name: 'Claude Sonnet',
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    supportsThinking: true,
  },
  {
    id: 'opus',
    name: 'Claude Opus',
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
    supportsThinking: true,
  },
  {
    id: 'haiku',
    name: 'Claude Haiku',
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
    supportsThinking: true,
  },
]

// Opciones comunes: sin tools ni configuración de Claude Code (CLAUDE.md, settings...):
// manda la configuración de kyubi
function baseOptions(model: string, system: string, cwd: string): Options {
  return {
    model,
    systemPrompt: system,
    cwd,
    tools: [], // desactiva las tools integradas (Read, Bash...)
    settingSources: [],
    includePartialMessages: true, // eventos de streaming (texto token a token)
    env: { ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: 'kyubi-code/0.1' },
  }
}

export class ClaudeSdkProvider implements Provider {
  readonly id = PROVIDER_ID

  constructor(private runQuery: typeof query = query) {} // los tests pasan otro

  readonly fallbackModels = MODELS

  models(): ModelInfo[] {
    // Los alias fijos valen siempre, los liste el SDK o no
    const listed = cachedModels(PROVIDER_ID, MODELS)
    return [
      ...MODELS.map((m) => listed.find((l) => l.id === m.id) ?? m),
      ...listed.filter((l) => !MODELS.some((m) => m.id === l.id)),
    ]
  }

  // Los alias que ofrece Claude Code. No indica los límites: se toman de la lista fija
  async fetchModels(signal: AbortSignal): Promise<ModelInfo[]> {
    const abortController = new AbortController()
    signal.addEventListener('abort', () => abortController.abort(), {
      once: true,
    })
    // Un prompt que no envía nada: la sesión solo sirve para preguntar
    async function* idle(): AsyncGenerator<never> {
      await new Promise((resolve) =>
        abortController.signal.addEventListener('abort', resolve),
      )
    }
    const session = this.runQuery({
      prompt: idle(),
      options: {
        ...baseOptions('sonnet', '', process.cwd()),
        persistSession: false,
        abortController,
      },
    })
    try {
      const models = await session.supportedModels()
      return models
        .filter((m) => m.value !== 'default')
        .map((m) => {
          const base = MODELS.find((s) => s.id === m.value.split('[')[0])
          return {
            id: m.value,
            name: m.displayName,
            contextWindow: m.value.includes('[1m]')
              ? 1_000_000
              : (base?.contextWindow ?? 200_000),
            maxOutputTokens: base?.maxOutputTokens ?? 32_000,
            supportsThinking: true,
          }
        })
    } finally {
      session.close()
      abortController.abort()
    }
  }

  // Un turno sin tools: el historial va como texto en el prompt
  async *stream(
    req: StreamRequest,
    signal: AbortSignal,
  ): AsyncIterable<ProviderEvent> {
    const abortController = new AbortController()
    signal.addEventListener('abort', () => abortController.abort(), {
      once: true,
    })
    const prompt = transcript(req.messages)
    const messages = this.runQuery({
      prompt,
      options: {
        ...baseOptions(req.model, req.system, process.cwd()),
        maxTurns: 1,
        persistSession: false,
        abortController,
      },
    })
    for await (const message of messages) {
      if (message.type === 'stream_event') {
        const event = message.event
        if (
          event.type === 'content_block_delta' &&
          event.delta.type === 'text_delta'
        ) {
          yield { type: 'text_delta', text: event.delta.text }
        }
      } else if (message.type === 'result') {
        yield { type: 'usage', usage: toUsage(message.usage) }
        yield { type: 'done', stopReason: 'end_turn' }
      }
    }
  }
}

export type ClaudeSdkAgentOptions = {
  model: string
  system: string
  cwd: string
  tools: ToolRegistry
  permissions?: Permissions
  hooks?: HookRunner
  protectedRoot?: string // paso 24
  dialogs?: Mutex
  agentId?: string
  parentAgentId?: string
  messages?: Message[]
  sdkSessionId?: string // para continuar la conversación del lado del SDK
  maybeCompact?: AgentOptions['maybeCompact'] // nuestra compaction automática
  maxTurns?: number
  query?: typeof query // los tests pasan uno simulado
}

export class ClaudeSdkAgent implements AgentRunner {
  readonly id: string
  messages: Message[]
  private sdkSessionId: string | undefined
  private lastUsage: Usage | undefined
  private queued: string[] = []
  private toolRunner: ToolRunner

  constructor(private opts: ClaudeSdkAgentOptions) {
    this.id = opts.agentId ?? 'main'
    this.messages = opts.messages ?? []
    this.sdkSessionId = opts.sdkSessionId
    this.toolRunner = new ToolRunner({
      tools: opts.tools,
      cwd: opts.cwd,
      agentId: this.id,
      dialogs: opts.dialogs ?? new Mutex(),
      permissions: opts.permissions,
      hooks: opts.hooks,
      protectedRoot: opts.protectedRoot,
    })
  }

  moveTo(cwd: string, protectedRoot?: string, hooks?: HookRunner): void {
    this.toolRunner.moveTo(cwd, protectedRoot, hooks)
  }

  enqueue(text: string): void {
    this.queued.push(text)
  }

  takeQueued(): string[] {
    return this.queued.splice(0)
  }

  run(input: string, signal: AbortSignal): AsyncIterable<AgentEvent> {
    const channel = new Channel<AgentEvent>()
    const emit: Emit = (event) =>
      channel.push({
        ...event,
        agentId: this.id,
        parentAgentId: this.opts.parentAgentId,
      })
    const out: ToolOutput = { emit, forward: (event) => channel.push(event) }

    this.loop(input, signal, out)
      .catch((error) => {
        if (signal.aborted) return emit({ type: 'done', reason: 'aborted' })
        emit({ type: 'error', error: errorMessage(error), retryable: false })
        emit({ type: 'done', reason: 'error' })
      })
      .finally(() => channel.close())
    return channel
  }

  private async loop(input: string, signal: AbortSignal, out: ToolOutput) {
    let prompt: string | undefined = input
    while (prompt !== undefined) {
      const done = await this.runQuery(prompt, signal, out)
      if (done.reason !== 'completed' || signal.aborted) return out.emit(done)
      // Lo que el usuario escribió mientras tanto se envía como un mensaje nuevo
      const queued = this.takeQueued()
      prompt = queued.length ? queued.join('\n\n') : undefined
      if (prompt === undefined) out.emit(done)
    }
  }

  private async runQuery(
    input: string,
    signal: AbortSignal,
    out: ToolOutput,
  ): Promise<DoneEvent> {
    await this.compactIfNeeded(signal, out.emit)
    const user = userMessage(input)
    // Sin sesión del SDK pero con historial (cambio de modelo, rewind, compaction...):
    // el SDK no conoce la conversación, así que se la pasamos como texto
    const prompt =
      !this.sdkSessionId && this.messages.length
        ? `${transcript(this.messages)}\n\n---\n\n${input}`
        : input
    this.addMessage(user, out.emit)

    const abortController = new AbortController()
    signal.addEventListener('abort', () => abortController.abort(), {
      once: true,
    })
    const mapper = new SdkMessageMapper(
      (event) => {
        if (event.type === 'usage') this.lastUsage = event.usage
        out.emit(event)
      },
      (message) => this.addMessage(message, out.emit),
    )

    const messages = (this.opts.query ?? query)({
      prompt,
      options: {
        ...baseOptions(this.opts.model, this.opts.system, this.opts.cwd),
        mcpServers: { [SERVER_NAME]: this.toolServer(signal, out) },
        // Solo nuestras tools. Los hooks y permisos no se comprueban aquí sino al
        // ejecutar cada una (ToolRunner), en el mismo orden que en nuestro loop
        canUseTool: async (name, toolInput) =>
          name.startsWith(PREFIX)
            ? { behavior: 'allow', updatedInput: toolInput }
            : { behavior: 'deny', message: `Tool no disponible: ${name}` },
        resume: this.sdkSessionId,
        maxTurns: this.opts.maxTurns ?? 50,
        abortController,
      },
    })

    for await (const message of messages) {
      if (message.type === 'system' && message.subtype === 'init') {
        this.sdkSessionId = message.session_id
      }
      const done = mapper.handle(message)
      if (done) return this.finish(done, out.emit)
    }
    mapper.flush()
    const reason = signal.aborted ? 'aborted' : 'completed'
    return this.finish({ type: 'done', reason }, out.emit)
  }

  // El SDK ejecuta el loop, así que solo podemos compactar entre mensajes. Su
  // compaction automática sigue activa por si el contexto se llena a mitad de uno
  private async compactIfNeeded(signal: AbortSignal, emit: Emit) {
    let compacted
    try {
      compacted = await this.opts.maybeCompact?.(
        this.messages,
        this.lastUsage,
        signal,
      )
    } catch (error) {
      if (signal.aborted) throw error
      // Se sigue con la sesión del SDK, que tiene su propia compaction
      emit({
        type: 'notice',
        level: 'error',
        text: `No se pudo compactar: ${errorMessage(error)}`,
      })
    }
    if (!compacted) return
    const tokensBefore =
      (this.lastUsage?.inputTokens ?? 0) + (this.lastUsage?.outputTokens ?? 0)
    this.messages = compacted.messages
    this.lastUsage = undefined
    this.sdkSessionId = undefined // el SDK empieza otra sesión con el resumen
    emit({
      type: 'compaction',
      summary: compacted.summary,
      summaryId: compacted.summaryId,
      firstKeptId: compacted.firstKeptId,
      tokensBefore,
    })
  }

  // La sesión del SDK se anota DESPUÉS de sus mensajes: así la sesión guardada
  // sabe hasta dónde conoce el SDK la conversación
  private finish(done: DoneEvent, emit: Emit): DoneEvent {
    if (this.sdkSessionId) {
      emit({
        type: 'provider_session',
        provider: PROVIDER_ID,
        id: this.sdkSessionId,
      })
    }
    return done
  }

  // Nuestras tools como servidor MCP en proceso. Se publica su JSON Schema tal cual
  // (el que reciben los demás providers) y los argumentos llegan enteros: los valida
  // el registry. Esperar aquí a que el usuario responda es seguro: las tools MCP en
  // proceso no tienen timeout por defecto
  private toolServer(signal: AbortSignal, out: ToolOutput) {
    const server = createSdkMcpServer({ name: SERVER_NAME })
    const mcp = server.instance.server
    mcp.registerCapabilities({ tools: {} })
    mcp.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: this.opts.tools.specs().map((spec) => ({
        name: spec.name,
        description: spec.description,
        inputSchema: { ...spec.inputSchema, type: 'object' as const },
      })),
    }))
    mcp.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const result = await this.toolRunner.run(
        {
          type: 'tool_use',
          id: newId(),
          name: params.name,
          input: params.arguments ?? {},
        },
        signal,
        out,
      )
      return {
        content: [{ type: 'text' as const, text: result.content }],
        isError: result.isError,
      }
    })
    return server
  }

  private addMessage(message: Message, emit: Emit) {
    this.messages.push(message)
    emit({ type: 'message_added', message })
  }
}

// Traduce los mensajes del SDK a nuestros eventos y mensajes
export class SdkMessageMapper {
  private turn = 0
  private pending: {
    id: string
    blocks: ContentBlock[]
    usage?: Usage
    stop?: string | null
  } | null = null

  constructor(
    private emit: Emit,
    private addMessage: (message: Message) => void,
  ) {}

  // Devuelve el evento `done` cuando la ejecución termina
  handle(message: SDKMessage): DoneEvent | undefined {
    switch (message.type) {
      case 'stream_event': {
        const event = message.event
        if (event.type === 'message_start')
          this.emit({ type: 'turn_start', turn: ++this.turn })
        if (event.type === 'content_block_delta') {
          if (event.delta.type === 'text_delta')
            this.emit({ type: 'text_delta', text: event.delta.text })
          if (event.delta.type === 'thinking_delta') {
            this.emit({ type: 'thinking_delta', text: event.delta.thinking })
          }
        }
        return undefined
      }
      case 'assistant': {
        // El SDK manda el mensaje del asistente en varios trozos con el mismo id
        if (this.pending && this.pending.id !== message.message.id) this.flush()
        this.pending ??= { id: message.message.id, blocks: [] }
        this.pending.blocks.push(...message.message.content.flatMap(toBlock))
        this.pending.usage = toUsage(message.message.usage)
        this.pending.stop = message.message.stop_reason
        return undefined
      }
      case 'user': {
        this.flush()
        const content = message.message.content
        const blocks: ContentBlock[] =
          typeof content === 'string'
            ? [{ type: 'text', text: content }]
            : content.flatMap((block): ContentBlock[] =>
                block.type === 'tool_result'
                  ? [
                      {
                        type: 'tool_result',
                        toolUseId: block.tool_use_id,
                        content: resultText(block.content),
                        isError: block.is_error ?? false,
                      },
                    ]
                  : block.type === 'text'
                    ? [{ type: 'text', text: block.text }]
                    : [],
              )
        if (blocks.length)
          this.addMessage({ id: newId(), role: 'user', content: blocks })
        return undefined
      }
      case 'result': {
        this.flush()
        if (message.subtype === 'success')
          return { type: 'done', reason: 'completed' }
        if (message.subtype === 'error_max_turns')
          return { type: 'done', reason: 'max_turns' }
        this.emit({
          type: 'error',
          error: `Claude: ${message.subtype}`,
          retryable: false,
        })
        return { type: 'done', reason: 'error' }
      }
      default:
        return undefined
    }
  }

  flush() {
    if (!this.pending) return
    const { blocks, usage, stop } = this.pending
    this.pending = null
    if (usage) this.emit({ type: 'usage', usage })
    this.addMessage({ id: newId(), role: 'assistant', content: blocks })
    const stopReason: StopReason =
      stop === 'tool_use'
        ? 'tool_use'
        : stop === 'max_tokens'
          ? 'max_tokens'
          : 'end_turn'
    this.emit({ type: 'turn_end', turn: this.turn, stopReason })
  }
}

type SdkBlock = { type: string; [key: string]: unknown }

function toBlock(sdkBlock: unknown): ContentBlock[] {
  const block = sdkBlock as SdkBlock
  if (block.type === 'text') return [{ type: 'text', text: String(block.text) }]
  if (block.type === 'thinking') {
    return [
      {
        type: 'thinking',
        text: String(block.thinking),
        providerData: {
          provider: PROVIDER_ID,
          data: { signature: block.signature },
        },
      },
    ]
  }
  if (block.type === 'tool_use') {
    return [
      {
        type: 'tool_use',
        id: String(block.id),
        name: stripPrefix(String(block.name)),
        input: block.input,
      },
    ]
  }
  return []
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((block) =>
        block?.type === 'text' ? block.text : `[${block?.type}]`,
      )
      .join('\n')
  }
  return ''
}

function toUsage(usage: {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens?: number | null
  cache_creation_input_tokens?: number | null
}): Usage {
  const cached = usage.cache_read_input_tokens ?? 0
  return {
    // Con caché, input_tokens es solo la parte NO cacheada: para el % de contexto hay que sumarlo todo
    inputTokens:
      usage.input_tokens + cached + (usage.cache_creation_input_tokens ?? 0),
    outputTokens: usage.output_tokens,
    cachedTokens: cached,
  }
}

function stripPrefix(name: string): string {
  return name.startsWith(PREFIX) ? name.slice(PREFIX.length) : name
}

// Límite por resultado, para que el historial quepa aunque el SDK ya haya
// compactado su propia sesión
const MAX_RESULT = 4_000

// Los bloques thinking no se reenvían
function blockText(block: ContentBlock): string {
  switch (block.type) {
    case 'text':
      return block.text
    case 'tool_use':
      return `[tool ${block.name}] ${JSON.stringify(block.input)}`
    case 'tool_result':
      return `[${block.isError ? 'error de tool' : 'resultado de tool'}] ${
        block.content.length > MAX_RESULT
          ? `${block.content.slice(0, MAX_RESULT)} [recortado]`
          : block.content
      }`
    default:
      return ''
  }
}

// Historial como texto (para cuando el SDK no conoce la conversación)
export function transcript(messages: readonly Message[]): string {
  if (messages.length === 1) return messages[0]!.content.map(blockText).join('')
  const lines = messages.flatMap((message) => {
    const text = message.content.map(blockText).join('\n').trim()
    return text
      ? [`${message.role === 'user' ? 'Usuario' : 'Asistente'}: ${text}`]
      : []
  })
  return `<conversacion_anterior>\n${lines.join('\n\n')}\n</conversacion_anterior>`
}
