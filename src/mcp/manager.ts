import { Client } from '@modelcontextprotocol/sdk/client/index'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp'
import { z } from 'zod'
import { defineTool, type AnyTool } from '../core/tools'
import type { McpServerConfig, McpServerStatus } from './types'

const CONNECT_TIMEOUT_MS = 30_000

type Connection = { client: Client; tools: AnyTool[] }

export class McpManager {
  private connections = new Map<string, Connection>()
  private statuses = new Map<string, McpServerStatus>()

  constructor(
    private servers: Record<string, McpServerConfig>,
    private cwd: string,
  ) {}

  // Conecta todos en paralelo. Un servidor que falla no impide arrancar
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
      const client = new Client({ name: 'kyubi', version: '0.1.1' })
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
      stderr: 'ignore', // Los logs del servidor ensuciarían la TUI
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
    // Los providers solo aceptan [a-zA-Z0.9_-] y como mucho 64 caracteres
    name: `mcp__${server}__${tool.name}`
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 64),
    description:
      tool.description ?? `Tool ${tool.name} del servidor MCP ${server}`,
    // La validación la hace el servidor. Al modelo le mandamos su JSON Schema tal cual
    schema: z.record(z.string(), z.unknown()),
    jsonSchema,
    readOnly: tool.annotations?.readOnlyHint ?? false,
    async execute(input, ctx) {
      const result = await client.callTool(
        { name: tool.name, arguments: input },
        undefined,
        { signal: ctx.signal },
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
      setTimeout(() => reject(new Error(`Sin respuesta en ${ms / 1_000}`)), ms),
    ),
  ])
}
