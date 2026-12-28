[← Paso 6](06-openai.md) · [Índice](../ROADMAP.md) · [Paso 8 →](08-tools-reales.md)

# Paso 7 — Tokens, contexto y caché

*Fase B — Primer modelo real*

**Objetivo**: saber cuánto contexto llevas. Lo necesitan la barra de estado (paso 15) y la compaction (paso 19).

`UsageTracker` acumula los tokens de la sesión y recuerda los del último turno. **El % de contexto se calcula con el último turno**, que ya incluye todo el historial; sumar todos los turnos contaría el historial muchas veces.

La caché de prompts: los providers reutilizan el procesamiento del prefijo de la petición si es idéntico al de una anterior. Por eso el system prompt y las tools van primero y no cambian, y el harness envía un `sessionId` estable que OpenAI usa como `prompt_cache_key`. En el segundo turno de una conversación deberías ver tokens `cached`.

Con suscripción no pagas por token, así que se muestran tokens y % de contexto en vez de dinero.

## Instala

No hay dependencias nuevas en este paso.

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `src/harness.ts` (archivo completo)

````ts
// El Harness junta todas las piezas (provider, tools, agente...) y es lo único que
// usan la TUI y el modo headless. Si algo se puede hacer desde la TUI, se hace
// llamando a un método de aquí, así que también funciona en headless.
import { Agent } from './core/agent.ts'
import type { AgentEvent } from './core/events.ts'
import { findModel, type ModelInfo, type Provider } from './core/provider.ts'
import { ToolRegistry } from './core/tools.ts'
import { newId } from './core/types.ts'
import { UsageTracker } from './core/usage.ts'
import { createProvider } from './providers/index.ts'
import { echoTool } from './tools/echo.ts'

export type HarnessOptions = {
  provider: string | Provider // un id, o una instancia (los tests pasan un MockProvider)
  model?: string
  cwd?: string
}

export class Harness {
  readonly provider: Provider
  readonly model: ModelInfo
  readonly cwd: string
  readonly tools: ToolRegistry
  readonly agent: Agent
  readonly usage = new UsageTracker()
  readonly sessionId = newId()

  constructor(opts: HarnessOptions) {
    this.provider =
      typeof opts.provider === 'string'
        ? createProvider(opts.provider)
        : opts.provider
    this.model = findModel(
      this.provider,
      opts.model ?? this.provider.models()[0]!.id,
    )
    this.cwd = opts.cwd ?? process.cwd()
    this.tools = new ToolRegistry([echoTool])
    this.agent = new Agent({
      provider: this.provider,
      model: this.model.id,
      tools: this.tools,
      system: 'Eres un asistente de programación.',
      cwd: this.cwd,
      sessionId: this.sessionId,
    })
  }

  // Lo que pasa cuando el usuario envía un mensaje
  async *submit(text: string, signal: AbortSignal): AsyncIterable<AgentEvent> {
    for await (const event of this.agent.run(text, signal)) {
      if (event.type === 'usage') this.usage.add(event.usage)
      yield event
    }
  }
}
````

### `src/headless.ts` (cambios)

````diff
@@ -1,6 +1,7 @@
 // Modo headless: `kyubi -p "prompt"`. Sin TUI.
 // La respuesta va a stdout y el resto (tools, errores) a stderr, así puedes
 // redirigir la respuesta a un archivo sin mezclarla con el progreso.
+import { formatTokens } from './core/usage.ts'
 import { Harness } from './harness.ts'
 
 export type HeadlessOptions = {
@@ -40,5 +41,11 @@ export async function runHeadless(opts: HeadlessOptions): Promise<void> {
         break
     }
   }
+  const { total } = harness.usage
+  const context = harness.usage.context(harness.model)
+  console.error(
+    `tokens: in ${formatTokens(total.inputTokens)} (cached ${formatTokens(total.cachedTokens ?? 0)})` +
+      ` / out ${formatTokens(total.outputTokens)} — ${context.percent}% de contexto`,
+  )
   if (!ok) process.exitCode = 1
 }
````

### `src/core/agent.ts` (cambios)

````diff
@@ -16,6 +16,7 @@ export type AgentOptions = {
   parentAgentId?: string
   messages?: Message[] // historial previo (resume, paso 17)
   retryBaseMs?: number // espera antes del primer reintento (los tests usan 0)
+  sessionId?: string // se pasa al provider para la caché de prompts
 }
 
 // Lo que la UI y los subagentes necesitan de un agente. En el paso 25 lo
@@ -102,6 +103,7 @@ export class Agent implements AgentRunner {
             system: this.opts.system,
             messages: this.messages,
             tools: this.opts.tools.specs(),
+            sessionId: this.opts.sessionId,
           },
           signal,
         )
````

### `src/core/usage.ts` (nuevo)

````ts
// Contabilidad de tokens. Ojo: el % de contexto se calcula con el inputTokens del
// ÚLTIMO turno (que ya incluye todo el historial), no con la suma de todos los turnos.
import type { ModelInfo } from './provider.ts'
import type { Usage } from './types.ts'

export type ContextUsage = { used: number; window: number; percent: number }

const empty = (): Usage => ({
  inputTokens: 0,
  outputTokens: 0,
  cachedTokens: 0,
})

export class UsageTracker {
  last: Usage = empty()
  total: Usage = empty()

  add(usage: Usage): void {
    this.last = usage
    this.total = {
      inputTokens: this.total.inputTokens + usage.inputTokens,
      outputTokens: this.total.outputTokens + usage.outputTokens,
      cachedTokens: (this.total.cachedTokens ?? 0) + (usage.cachedTokens ?? 0),
    }
  }

  context(model: ModelInfo): ContextUsage {
    // Lo que ocupará el próximo turno: la entrada del último + lo que generó
    const used = this.last.inputTokens + this.last.outputTokens
    return {
      used,
      window: model.contextWindow,
      percent: Math.round((used / model.contextWindow) * 100),
    }
  }

  reset(): void {
    this.last = empty()
    this.total = empty()
  }
}

export function formatTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
}
````

### `src/core/usage.test.ts` (nuevo)

````ts
import { expect, test } from 'bun:test'
import { formatTokens, UsageTracker } from './usage.ts'

const model = {
  id: 'm',
  name: 'm',
  contextWindow: 10_000,
  maxOutputTokens: 1000,
}

test('acumula el total y recuerda el último turno', () => {
  const usage = new UsageTracker()
  usage.add({ inputTokens: 1000, outputTokens: 100, cachedTokens: 0 })
  usage.add({ inputTokens: 1200, outputTokens: 50, cachedTokens: 1000 })
  expect(usage.total).toEqual({
    inputTokens: 2200,
    outputTokens: 150,
    cachedTokens: 1000,
  })
  expect(usage.last.inputTokens).toBe(1200)
})

test('el % de contexto usa solo el último turno', () => {
  const usage = new UsageTracker()
  usage.add({ inputTokens: 4000, outputTokens: 0 })
  usage.add({ inputTokens: 4500, outputTokens: 500 })
  expect(usage.context(model)).toEqual({
    used: 5000,
    window: 10_000,
    percent: 50,
  })
})

test('formatTokens', () => {
  expect(formatTokens(950)).toBe('950')
  expect(formatTokens(12_345)).toBe('12.3k')
})
````

## Comprueba

```bash
bun test
bun src/cli.ts -p "echo: x"
# ... tokens: in 568 (cached 0) / out 43 — 0% de contexto
```

---

[← Paso 6](06-openai.md) · [Índice](../ROADMAP.md) · [Paso 8 →](08-tools-reales.md)
