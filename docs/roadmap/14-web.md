[← Paso 13](13-question-tasks.md) · [Índice](../ROADMAP.md) · [Paso 15 →](15-tui.md)

# Paso 14 — Tools web

*Fase C — Agente útil*

**Objetivo**: leer documentación y buscar en internet.

- `webfetch(url)`: descarga la página y convierte el HTML a Markdown con `turndown` (sin scripts ni estilos). Se pide permiso **por dominio** (`webfetch(docs.bun.sh)`): no modifica nada, pero envía datos fuera (la propia URL).
- `websearch(query)`: usa la API de Brave Search, que tiene plan gratuito. Solo se activa si existe `BRAVE_API_KEY`. (Los buscadores sin API, como DuckDuckGo, bloquean las peticiones automáticas.)

Los tests levantan un servidor local con `Bun.serve({ port: 0 })`, así no dependen de internet.

## Instala

````bash
bun add turndown@7
bun add -d @types/turndown
````

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `src/harness.ts` (cambios)

````diff
@@ -21,6 +21,7 @@ import { echoTool } from './tools/echo.ts'
 import { builtinTools } from './tools/index.ts'
 import { questionTool } from './tools/question.ts'
 import { taskTools } from './tools/tasks.ts'
+import { webTools } from './tools/web.ts'
 
 export type HarnessOptions = {
   config: Config
@@ -66,6 +67,7 @@ export class Harness {
 
     this.tools = new ToolRegistry([
       ...builtinTools(),
+      ...webTools(),
       questionTool,
       ...taskTools(this.tasks),
       // echo solo hace falta para el guion por defecto del mock
````

### `src/tools/web.ts` (nuevo)

````ts
// Tools web: descargar una página (webfetch) y buscar en internet (websearch).
import TurndownService from 'turndown'
import { z } from 'zod'
import { defineTool, type AnyTool } from '../core/tools.ts'

const TIMEOUT_MS = 30_000
const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
})
turndown.remove(['script', 'style', 'noscript', 'iframe', 'svg'])

export const webfetchTool = defineTool({
  name: 'webfetch',
  description: `Descarga una URL y devuelve su contenido. El HTML se convierte a Markdown.
Úsala para leer documentación o páginas que el usuario menciona.`,
  schema: z.object({
    url: z.url().describe('URL completa (http o https)'),
  }),
  // No modifica nada, pero envía datos fuera (la propia URL): se pregunta por dominio
  readOnly: false,
  permissionTarget: (input) => new URL(input.url).hostname,
  async execute({ url }, ctx) {
    const res = await fetch(url, {
      signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(TIMEOUT_MS)]),
      headers: { 'user-agent': 'kyubi-code (+https://github.com)' },
      redirect: 'follow',
    })
    if (!res.ok)
      throw new Error(`${url} respondió ${res.status} ${res.statusText}`)
    const type = res.headers.get('content-type') ?? ''
    if (type.includes('text/html')) {
      return `# ${res.url}\n\n${turndown.turndown(await res.text())}`
    }
    if (
      type.startsWith('text/') ||
      type.includes('json') ||
      type.includes('xml')
    ) {
      return await res.text()
    }
    throw new Error(`Tipo de contenido no soportado: ${type || 'desconocido'}`)
  },
})

// Usa la API de Brave Search (tiene plan gratuito): https://brave.com/search/api/
// Se activa solo si existe la variable BRAVE_API_KEY.
export const websearchTool = defineTool({
  name: 'websearch',
  description: `Busca en internet y devuelve una lista de resultados (título, URL y resumen).
Después usa webfetch para leer los resultados que te interesen.`,
  schema: z.object({
    query: z.string().describe('Términos de búsqueda'),
    count: z.number().int().min(1).max(20).default(8),
  }),
  readOnly: true,
  async execute({ query, count }, ctx) {
    const url = new URL('https://api.search.brave.com/res/v1/web/search')
    url.search = new URLSearchParams({
      q: query,
      count: String(count),
    }).toString()
    const res = await fetch(url, {
      signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(TIMEOUT_MS)]),
      headers: {
        accept: 'application/json',
        'x-subscription-token': process.env.BRAVE_API_KEY ?? '',
      },
    })
    if (!res.ok)
      throw new Error(
        `Brave Search respondió ${res.status}: ${await res.text()}`,
      )
    const data = (await res.json()) as {
      web?: { results?: { title: string; url: string; description?: string }[] }
    }
    const results = data.web?.results ?? []
    if (!results.length) return 'Sin resultados'
    return results
      .map(
        (r, i) =>
          `${i + 1}. ${r.title}\n   ${r.url}\n   ${stripTags(r.description ?? '')}`,
      )
      .join('\n\n')
  },
})

export function webTools(): AnyTool[] {
  return process.env.BRAVE_API_KEY
    ? [webfetchTool, websearchTool]
    : [webfetchTool]
}

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, '')
}
````

### `src/tools/web.test.ts` (nuevo)

````ts
import { afterAll, expect, test } from 'bun:test'
import { ToolRegistry } from '../core/tools.ts'
import { webfetchTool } from './web.ts'

// Servidor local: los tests no dependen de internet
const server = Bun.serve({
  port: 0,
  routes: {
    '/doc': () =>
      new Response(
        '<html><head><style>.x{}</style><script>alert(1)</script></head><body><h1>Título</h1><p>Hola <b>mundo</b></p></body></html>',
        { headers: { 'content-type': 'text/html' } },
      ),
    '/data.json': () => Response.json({ ok: true }),
    '/missing': () => new Response('no', { status: 404 }),
  },
})
afterAll(() => server.stop())

const tools = new ToolRegistry([webfetchTool])
const ctx = { cwd: '.', signal: new AbortController().signal, agentId: 'test' }
const fetchUrl = (path: string) =>
  tools.run('webfetch', { url: `${server.url}${path.slice(1)}` }, ctx)

test('convierte HTML a Markdown sin scripts ni estilos', async () => {
  const result = await fetchUrl('/doc')
  expect(result.isError).toBe(false)
  expect(result.content).toContain('# Título')
  expect(result.content).toContain('Hola **mundo**')
  expect(result.content).not.toContain('alert')
})

test('devuelve JSON tal cual', async () => {
  expect((await fetchUrl('/data.json')).content).toBe('{"ok":true}')
})

test('un 404 es un error', async () => {
  expect((await fetchUrl('/missing')).content).toContain('404')
})

test('el permiso se pide por dominio', () => {
  expect(
    webfetchTool.permissionTarget!({ url: 'https://docs.bun.sh/api/http' }),
  ).toBe('docs.bun.sh')
})
````

## Comprueba

```bash
bun test
bun src/cli.ts -p "lee https://bun.sh/docs/api/http y resume las opciones de Bun.serve" --provider openai
```

## Para entender (y trampas)

- `websearch` no está probado contra la API real de Brave (necesita tu key). Si cambia el formato, el ajuste está en una sola función.

---

[← Paso 13](13-question-tasks.md) · [Índice](../ROADMAP.md) · [Paso 15 →](15-tui.md)
