[← Paso 3](03-headless.md) · [Índice](../ROADMAP.md) · [Paso 5 →](05-agent-loop.md)

# Paso 4 — Tools y ToolRegistry

*Fase A — Núcleo*

**Objetivo**: definir qué es una tool y cómo se describe al modelo.

Una tool (`src/core/tools.ts`) tiene:

- `name` y `description`: **la descripción es prompt**. El modelo decide si usarla y cómo basándose en ella.
- `schema`: un schema de zod. Sirve para dos cosas: generar el JSON Schema que se envía al modelo (`z.toJSONSchema`) y validar lo que el modelo manda (los modelos se equivocan con los argumentos a menudo).
- `readOnly`: si solo lee. Lo usarán los permisos (paso 10) y la ejecución en paralelo (paso 11).
- `permissionTarget`: qué se compara con las reglas de permisos (el comando en bash, la ruta en edit...).
- `execute(input, ctx)`: hace el trabajo. Si lanza una excepción, el modelo recibe el error como texto.

`ToolRegistry.run()` **nunca lanza**: valida, ejecuta, captura errores y recorta salidas enormes. Así un fallo de una tool se convierte en información para el modelo en vez de romper el loop.

`defineTool()` no hace nada en tiempo de ejecución; existe para que TypeScript infiera el tipo del input a partir del schema.

## Instala

````bash
bun add zod@^4.6.7
````

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `src/core/tools.ts` (nuevo)

````ts
// Qué es una tool, cómo se describe al modelo y cómo se ejecuta de forma segura.
import { z } from 'zod'
import type { ToolSpec } from './provider.ts'

export interface ToolContext {
  cwd: string
  signal: AbortSignal
  agentId: string
}

export interface Tool<I> {
  name: string
  description: string // esto es prompt: el modelo decide en base a ello
  schema: z.ZodType<I> // → JSON Schema para el ToolSpec
  jsonSchema?: Record<string, unknown> // si existe, se usa en vez de convertir `schema` (MCP, paso 22)
  readOnly: boolean // para permisos y para paralelizar
  // Qué se compara con las reglas de permisos (paso 10): el comando en bash, la ruta en edit...
  permissionTarget?(input: I): string
  execute(input: I, ctx: ToolContext): Promise<string> // lanzar = error → tool_result con isError
}

// El registry guarda tools con inputs distintos; aquí `any` es intencionado
export type AnyTool = Tool<any>

// Helper para que TypeScript infiera `I` a partir del schema
export function defineTool<I>(tool: Tool<I>): Tool<I> {
  return tool
}

export type ToolResult = { content: string; isError: boolean }

// Las salidas enormes se comen el contexto: se recortan
export const MAX_TOOL_OUTPUT = 30_000

export function truncate(text: string, max = MAX_TOOL_OUTPUT): string {
  if (text.length <= max) return text
  const omitted = text.length - max
  return `${text.slice(0, max)}\n\n[... salida truncada: ${omitted} caracteres omitidos]`
}

export class ToolRegistry {
  private tools = new Map<string, AnyTool>()

  constructor(tools: AnyTool[] = []) {
    for (const tool of tools) this.register(tool)
  }

  register(tool: AnyTool): void {
    if (this.tools.has(tool.name))
      throw new Error(`Tool duplicada: ${tool.name}`)
    this.tools.set(tool.name, tool)
  }

  get(name: string): AnyTool | undefined {
    return this.tools.get(name)
  }

  list(): AnyTool[] {
    return [...this.tools.values()]
  }

  // Lo que se envía al provider
  specs(): ToolSpec[] {
    return this.list().map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.jsonSchema ?? toJsonSchema(tool.schema),
    }))
  }

  // Subconjunto de tools (lo usan los subagentes, paso 23)
  filter(predicate: (tool: AnyTool) => boolean): ToolRegistry {
    return new ToolRegistry(this.list().filter(predicate))
  }

  // Valida el input y ejecuta. Nunca lanza: los errores vuelven al modelo como texto,
  // para que pueda corregirse (el modelo se equivoca con los argumentos a menudo).
  async run(
    name: string,
    input: unknown,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    const tool = this.tools.get(name)
    if (!tool)
      return { content: `Error: la tool "${name}" no existe`, isError: true }

    const parsed = tool.schema.safeParse(input)
    if (!parsed.success) {
      return {
        content: `Error: input inválido para ${name}:\n${z.prettifyError(parsed.error)}`,
        isError: true,
      }
    }
    try {
      const content = await tool.execute(parsed.data, ctx)
      return { content: truncate(content), isError: false }
    } catch (error) {
      return { content: `Error: ${errorMessage(error)}`, isError: true }
    }
  }
}

export function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  // io: 'input' → los campos con .default() no salen como obligatorios
  const { $schema: _, ...json } = z.toJSONSchema(schema, { io: 'input' })
  return json
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
````

### `src/tools/echo.ts` (nuevo)

````ts
// Tool de juguete para probar el loop
import { z } from 'zod'
import { defineTool } from '../core/tools.ts'

export const echoTool = defineTool({
  name: 'echo',
  description: 'Devuelve el texto que recibe. Úsala solo para pruebas.',
  schema: z.object({ text: z.string().describe('Texto a devolver') }),
  readOnly: true,
  async execute(input) {
    return input.text
  },
})
````

### `src/core/tools.test.ts` (nuevo)

````ts
import { expect, test } from 'bun:test'
import { z } from 'zod'
import { echoTool } from '../tools/echo.ts'
import { defineTool, ToolRegistry, truncate } from './tools.ts'

const ctx = { cwd: '.', signal: new AbortController().signal, agentId: 'test' }

test('specs() genera JSON Schema', () => {
  const registry = new ToolRegistry([echoTool])
  expect(registry.specs()).toEqual([
    {
      name: 'echo',
      description: echoTool.description,
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Texto a devolver' },
        },
        required: ['text'],
      },
    },
  ])
})

test('ejecuta una tool válida', async () => {
  const registry = new ToolRegistry([echoTool])
  expect(await registry.run('echo', { text: 'hola' }, ctx)).toEqual({
    content: 'hola',
    isError: false,
  })
})

test('un input inválido devuelve un error legible sin lanzar', async () => {
  const registry = new ToolRegistry([echoTool])
  const result = await registry.run('echo', { text: 42 }, ctx)
  expect(result.isError).toBe(true)
  expect(result.content).toContain('input inválido para echo')
  expect(result.content).toContain('text')
})

test('una tool que lanza devuelve isError', async () => {
  const boom = defineTool({
    name: 'boom',
    description: 'falla',
    schema: z.object({}),
    readOnly: true,
    async execute() {
      throw new Error('explotó')
    },
  })
  const registry = new ToolRegistry([boom])
  expect(await registry.run('boom', {}, ctx)).toEqual({
    content: 'Error: explotó',
    isError: true,
  })
})

test('una tool inexistente devuelve isError', async () => {
  const result = await new ToolRegistry().run('nope', {}, ctx)
  expect(result.isError).toBe(true)
})

test('truncate recorta salidas largas', () => {
  expect(truncate('abcdef', 3)).toStartWith('abc\n\n[... salida truncada: 3')
  expect(truncate('abc', 3)).toBe('abc')
})
````

## Comprueba

```bash
bun test           # 9 tests
bun check
```

## Para entender (y trampas)

- `toJsonSchema` usa `io: 'input'` para que los campos con `.default()` no se marquen como obligatorios: el modelo puede omitirlos.
- `jsonSchema` (opcional) permite dar el JSON Schema directamente. Lo usarán las tools MCP (paso 22), que ya traen el suyo.

---

[← Paso 3](03-headless.md) · [Índice](../ROADMAP.md) · [Paso 5 →](05-agent-loop.md)
