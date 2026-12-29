import { z } from 'zod'

export const McpServerConfigSchema = z.union([
  z.object({
    type: z.literal('stdio').optional(),
    command: z.string(),
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).optional(),
  }),
  z.object({
    type: z.literal('http'),
    url: z.url(),
    headers: z.record(z.string(), z.string()).optional(),
  }),
])

export type McpServerConfig = z.infer<typeof McpServerConfigSchema>

export type McpServerStatus = {
  name: string
  state: 'connecting' | 'connected' | 'failed'
  error?: string
  toolCount: number
}
