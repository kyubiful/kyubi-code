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
