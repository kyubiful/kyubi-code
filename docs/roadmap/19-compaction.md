[← Paso 18](18-gestion-sesiones.md) · [Índice](../ROADMAP.md) · [Paso 20 →](20-hooks.md)

# Paso 19 — Compaction

*Fase E — Sesiones*

**Objetivo**: conversaciones largas sin reventar el contexto.

Cuando el último turno supera `compaction.threshold` (80% de la ventana por defecto), el propio modelo resume la conversación y se sigue con el resumen más los últimos mensajes:

- **Dónde cortar** (`splitPoint`): se conservan los últimos `keepLast` mensajes, pero empezando siempre en un mensaje escrito por el usuario. Así nunca se separa un `tool_use` de su `tool_result`.
- **Dentro del loop**: antes de cada llamada al modelo, `AgentOptions.maybeCompact` le pregunta al harness si hay que compactar. El harness conoce la config y el modelo; el agente solo sustituye su historial y emite un evento `compaction`. Así también se compacta en mitad de una tarea larga con muchas tools.
- **En la sesión**: se guarda una entrada `compaction` en el árbol. Al reconstruir los mensajes, esa entrada sustituye todo lo anterior por el resumen (como un par usuario/asistente) más los mensajes conservados. **El historial completo sigue en el archivo**: un rewind a antes de la compaction lo recupera.
- `/compact [instrucciones]` compacta a mano.

## Instala

No hay dependencias nuevas en este paso.

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `src/harness.ts` (cambios)

````diff
@@ -5,7 +5,7 @@ import { builtinCommands } from './commands/builtin.ts'
 import { loadCustomCommands } from './commands/custom.ts'
 import { CommandRegistry, parseCommand } from './commands/index.ts'
 import type { Command } from './commands/types.ts'
-import { Agent } from './core/agent.ts'
+import { Agent, type Compacted } from './core/agent.ts'
 import { Channel } from './core/channel.ts'
 import {
   configPaths,
@@ -19,7 +19,7 @@ import { Permissions, type PermissionMode } from './core/permissions.ts'
 import { findModel, type ModelInfo, type Provider } from './core/provider.ts'
 import { TaskStore } from './core/tasks.ts'
 import { errorMessage, ToolRegistry } from './core/tools.ts'
-import { messageText, newId, type Message } from './core/types.ts'
+import { messageText, newId, type Message, type Usage } from './core/types.ts'
 import { UsageTracker } from './core/usage.ts'
 import { createProvider } from './providers/index.ts'
 import {
@@ -27,6 +27,7 @@ import {
   restoreCheckpoints,
   type RewindMode,
 } from './session/checkpoints.ts'
+import { splitPoint, summarize, summaryMessages } from './session/compaction.ts'
 import { cleanupSessions, generateTitle } from './session/manager.ts'
 import { SessionStore } from './session/store.ts'
 import { echoTool } from './tools/echo.ts'
@@ -136,6 +137,8 @@ export class Harness {
       sessionId: this.session.id,
       permissions: this.permissions,
       reminder: () => this.tasks.reminder(),
+      maybeCompact: (messages, lastUsage, signal) =>
+        this.maybeCompact(messages, lastUsage, signal),
       messages,
     })
   }
@@ -268,9 +271,72 @@ export class Harness {
       case 'tasks_updated':
         this.session.append({ type: 'tasks', tasks: event.tasks })
         break
+      case 'compaction':
+        this.session.append({
+          type: 'compaction',
+          summary: event.summary,
+          summaryId: event.summaryId,
+          firstKeptId: event.firstKeptId,
+        })
+        this.usage.reset()
+        break
+    }
+  }
+
+  // Compaction automática: solo si está activada y se ha pasado del umbral
+  private async maybeCompact(
+    messages: Message[],
+    lastUsage: Usage | undefined,
+    signal: AbortSignal,
+  ): Promise<Compacted | undefined> {
+    const { auto, threshold } = this.config.compaction
+    if (!auto || !lastUsage) return undefined
+    const used = lastUsage.inputTokens + lastUsage.outputTokens
+    if (used < this.model.contextWindow * threshold) return undefined
+    return this.buildCompaction(messages, signal)
+  }
+
+  private async buildCompaction(
+    messages: Message[],
+    signal: AbortSignal,
+    instructions?: string,
+  ): Promise<Compacted | undefined> {
+    const keepFrom = splitPoint(messages, this.config.compaction.keepLast)
+    if (keepFrom === 0) return undefined // no hay nada que resumir
+    const summary = await summarize(
+      this.provider,
+      this.model.id,
+      messages.slice(0, keepFrom),
+      signal,
+      instructions,
+    )
+    const summaryId = newId()
+    return {
+      messages: [
+        ...summaryMessages(summary, summaryId),
+        ...messages.slice(keepFrom),
+      ],
+      summary,
+      summaryId,
+      firstKeptId: messages[keepFrom]?.id ?? null,
     }
   }
 
+  // /compact: compactar ahora, con instrucciones opcionales
+  async compact(instructions?: string): Promise<boolean> {
+    const compacted = await this.buildCompaction(
+      this.agent.messages,
+      AbortSignal.timeout(180_000),
+      instructions,
+    )
+    if (!compacted) return false
+    const { summary, summaryId, firstKeptId } = compacted
+    this.session.append({ type: 'compaction', summary, summaryId, firstKeptId })
+    this.usage.reset()
+    this.agent = this.createAgent(this.session.messages())
+    return true
+  }
+
   // Tras la primera respuesta, se pide un título en segundo plano
   private ensureTitle(): void {
     if (this.session.title || this.titlePending) return
````

### `src/commands/builtin.ts` (cambios)

````diff
@@ -277,6 +277,22 @@ export function builtinCommands(): Command[] {
         return handled
       },
     },
+    {
+      name: 'compact',
+      description: 'Resume la conversación para liberar contexto',
+      argsHint: '[instrucciones]',
+      source: 'builtin',
+      async run({ args, harness, print }) {
+        print('Compactando…')
+        const done = await harness.compact(args || undefined)
+        print(
+          done
+            ? 'Conversación compactada'
+            : 'No hay suficiente conversación que compactar',
+        )
+        return handled
+      },
+    },
     {
       name: 'tasks',
       description: 'Muestra la lista de tareas',
````

### `src/core/agent.ts` (cambios)

````diff
@@ -6,7 +6,13 @@ import type { PermissionAnswer, Permissions } from './permissions.ts'
 import type { QuestionAnswer } from './questions.ts'
 import { ProviderError, type Provider, type StopReason } from './provider.ts'
 import { errorMessage, type ToolContext, type ToolRegistry } from './tools.ts'
-import { newId, userMessage, type ContentBlock, type Message } from './types.ts'
+import {
+  newId,
+  userMessage,
+  type ContentBlock,
+  type Message,
+  type Usage,
+} from './types.ts'
 
 export type AgentOptions = {
   provider: Provider
@@ -24,6 +30,20 @@ export type AgentOptions = {
   // Texto que se añade al final de cada petición sin guardarlo en el historial
   // (p.ej. el recordatorio de tareas abiertas)
   reminder?: () => string | undefined
+  // Antes de cada llamada al modelo: si devuelve algo, el historial se sustituye por
+  // la versión compactada (paso 19). Lo decide el harness, que conoce la config.
+  maybeCompact?: (
+    messages: Message[],
+    lastUsage: Usage | undefined,
+    signal: AbortSignal,
+  ) => Promise<Compacted | undefined>
+}
+
+export type Compacted = {
+  messages: Message[]
+  summary: string
+  summaryId: string
+  firstKeptId: string | null
 }
 
 // Lo que la UI y los subagentes necesitan de un agente. En el paso 25 lo
@@ -46,6 +66,8 @@ export class Agent implements AgentRunner {
   private queued: string[] = []
   // Un solo diálogo con el usuario a la vez
   private dialogs = new Mutex()
+  // Uso del último turno: decide si hay que compactar
+  private lastUsage: Usage | undefined
 
   constructor(private opts: AgentOptions) {
     this.id = opts.agentId ?? 'main'
@@ -81,6 +103,7 @@ export class Agent implements AgentRunner {
     const maxTurns = this.opts.maxTurns ?? 50
 
     for (let turn = 1; turn <= maxTurns; turn++) {
+      await this.compactIfNeeded(signal, emit)
       emit({ type: 'turn_start', turn })
       const { blocks, stopReason } = await this.streamTurn(signal, emit)
       if (blocks.length) {
@@ -169,6 +192,7 @@ export class Agent implements AgentRunner {
               blocks.push({ ...event, type: 'tool_use' })
               break
             case 'usage':
+              this.lastUsage = event.usage
               emit(event)
               break
             case 'done':
@@ -361,6 +385,26 @@ export class Agent implements AgentRunner {
     ]
   }
 
+  private async compactIfNeeded(signal: AbortSignal, emit: Emit) {
+    const compacted = await this.opts.maybeCompact?.(
+      this.messages,
+      this.lastUsage,
+      signal,
+    )
+    if (!compacted) return
+    const tokensBefore =
+      (this.lastUsage?.inputTokens ?? 0) + (this.lastUsage?.outputTokens ?? 0)
+    this.messages = compacted.messages
+    this.lastUsage = undefined
+    emit({
+      type: 'compaction',
+      summary: compacted.summary,
+      summaryId: compacted.summaryId,
+      firstKeptId: compacted.firstKeptId,
+      tokensBefore,
+    })
+  }
+
   private takeQueued(): string[] {
     const queued = this.queued
     this.queued = []
````

### `src/core/config.ts` (cambios)

````diff
@@ -21,6 +21,13 @@ export const ConfigSchema = z.object({
   hooks: z.record(z.string(), z.unknown()).default({}), // se refina en el paso 20
   mcpServers: z.record(z.string(), z.unknown()).default({}), // se refina en el paso 22
   env: z.record(z.string(), z.string()).default({}), // variables para los comandos
+  compaction: z
+    .object({
+      auto: z.boolean().default(true),
+      threshold: z.number().min(0).max(1).default(0.8), // fracción de la ventana de contexto
+      keepLast: z.number().int().min(0).default(6), // mensajes recientes que no se resumen
+    })
+    .prefault({}),
   sessions: z
     .object({
       retentionDays: z.number().int().min(0).default(30), // 0 = no borrar nunca
````

### `src/core/events.ts` (cambios)

````diff
@@ -30,6 +30,13 @@ export type AgentEventBody =
   | { type: 'tasks_updated'; tasks: Task[] }
   | { type: 'notice'; level: 'info' | 'error'; text: string } // salida de los /comandos
   | { type: 'session_loaded'; messages: Message[] } // /clear, /resume: la UI se redibuja
+  | {
+      type: 'compaction' // la conversación se ha resumido (paso 19)
+      summary: string
+      summaryId: string
+      firstKeptId: string | null
+      tokensBefore: number
+    }
   | { type: 'file_changed'; change: FileChange } // write/edit: se guarda como checkpoint
   | { type: 'select_request'; request: SelectRequest } // un /comando pide elegir algo
 
````

### `src/session/compaction.ts` (nuevo)

````ts
// Compaction: cuando la conversación se acerca al límite de contexto, el propio modelo
// la resume y se sigue con el resumen + los últimos mensajes. El historial completo
// sigue en el JSONL, así que el rewind a un punto anterior sigue funcionando.
import type { Provider } from '../core/provider.ts'
import { userMessage, type Message } from '../core/types.ts'

export type CompactionOptions = {
  threshold: number // 0.8 = al 80% de la ventana
  keepLast: number // mensajes recientes que se conservan tal cual
  instructions?: string // de /compact <instrucciones>
}

const SUMMARY_PROMPT = `Resume la conversación anterior para poder continuarla sin ella. Incluye:
1. El objetivo del usuario y sus peticiones (con sus palabras cuando importe).
2. Decisiones tomadas y por qué.
3. Archivos leídos o modificados, con lo relevante de cada uno.
4. Errores encontrados y cómo se resolvieron.
5. Qué queda pendiente y cuál era el siguiente paso.
Sé concreto: rutas, nombres de funciones, comandos. No añadas nada que no esté en la conversación.`

// Dónde cortar: se conservan los últimos `keepLast` mensajes, pero empezando
// siempre en un mensaje escrito por el usuario. Así nunca se separa un tool_use
// de su tool_result. Devuelve el índice del primer mensaje conservado.
export function splitPoint(messages: Message[], keepLast: number): number {
  for (
    let i = Math.max(0, messages.length - keepLast);
    i < messages.length;
    i++
  ) {
    if (isUserPrompt(messages[i]!)) return i
  }
  return messages.length // no hay un buen punto: se resume todo
}

function isUserPrompt(message: Message): boolean {
  return (
    message.role === 'user' &&
    message.content.some((b) => b.type === 'text') &&
    !message.content.some((b) => b.type === 'tool_result')
  )
}

export async function summarize(
  provider: Provider,
  model: string,
  messages: Message[],
  signal: AbortSignal,
  instructions?: string,
): Promise<string> {
  const request = instructions
    ? `${SUMMARY_PROMPT}\n\nAdemás: ${instructions}`
    : SUMMARY_PROMPT
  let summary = ''
  const stream = provider.stream(
    {
      model,
      system: 'Eres un asistente que resume conversaciones de programación.',
      messages: [...messages, userMessage(request)],
      tools: [],
    },
    signal,
  )
  for await (const event of stream) {
    if (event.type === 'text_delta') summary += event.text
  }
  if (!summary.trim()) throw new Error('El modelo no devolvió ningún resumen')
  return summary.trim()
}

// El resumen entra en la conversación como un par usuario/asistente.
// Los ids derivan de `summaryId` para que sean siempre los mismos al recargar.
export function summaryMessages(summary: string, summaryId: string): Message[] {
  return [
    {
      id: `${summaryId}-summary`,
      role: 'user',
      content: [
        {
          type: 'text',
          text: `<resumen>\nLa conversación anterior se ha compactado. Este es su resumen:\n\n${summary}\n</resumen>`,
        },
      ],
    },
    {
      id: `${summaryId}-ack`,
      role: 'assistant',
      content: [
        { type: 'text', text: 'Entendido. Continúo a partir del resumen.' },
      ],
    },
  ]
}
````

### `src/session/store.ts` (cambios)

````diff
@@ -7,6 +7,7 @@ import { join } from 'node:path'
 import { kyubiHome, projectRoot } from '../core/paths.ts'
 import type { Task } from '../core/tasks.ts'
 import { newId, type Message } from '../core/types.ts'
+import { summaryMessages } from './compaction.ts'
 import type { SessionEntry, SessionEntryBody, SessionHeader } from './types.ts'
 
 export class SessionStore {
@@ -163,11 +164,25 @@ export class SessionStore {
     return path.reverse()
   }
 
-  // Los mensajes que hay que enviar al modelo
+  // Los mensajes que hay que enviar al modelo. Una entrada `compaction` sustituye
+  // todo lo anterior por el resumen, salvo los mensajes que se conservaron.
   messages(): Message[] {
-    return this.branch().flatMap((entry) =>
-      entry.type === 'message' ? [entry.message] : [],
-    )
+    let messages: Message[] = []
+    for (const entry of this.branch()) {
+      if (entry.type === 'message') messages.push(entry.message)
+      else if (entry.type === 'compaction') {
+        const kept = entry.firstKeptId
+          ? messages.slice(
+              Math.max(
+                0,
+                messages.findIndex((m) => m.id === entry.firstKeptId),
+              ),
+            )
+          : []
+        messages = [...summaryMessages(entry.summary, entry.summaryId), ...kept]
+      }
+    }
+    return messages
   }
 
   tasks(): Task[] {
````

### `src/session/types.ts` (archivo completo)

````ts
import type { Task } from '../core/tasks.ts'
import type { FileChange } from '../core/tools.ts'
import type { Message, Usage } from '../core/types.ts'

// Primera línea del archivo. `version` permite migrar el formato en el futuro.
export type SessionHeader = {
  type: 'session'
  version: 1
  sessionId: string
  cwd: string
  createdAt: string
  parentSessionId?: string // fork o subagente
}

// Cada línea siguiente es una entrada. `parentId` apunta a la entrada anterior,
// así que el archivo forma un árbol: la rama activa se obtiene siguiendo
// parentId desde la última entrada (eso permite el rewind y el fork del paso 18).
type EntryBase = { id: string; parentId: string | null; timestamp: string }

export type SessionEntryBody =
  | { type: 'message'; message: Message } // id de la entrada = message.id
  | { type: 'usage'; usage: Usage; model: string }
  | { type: 'tasks'; tasks: Task[] }
  | {
      type: 'compaction'
      summary: string
      summaryId: string
      firstKeptId: string | null
    } // paso 19
  | { type: 'checkpoint'; messageId: string; changes: FileChange[] } // paso 18
  | { type: 'rewind' } // paso 18: su parentId es el punto al que se vuelve
  | {
      type: 'meta'
      key: 'title' | 'provider_session' | (string & {})
      value: unknown
    }

export type SessionEntry = EntryBase & SessionEntryBody
````

### `src/ui/store.ts` (cambios)

````diff
@@ -93,6 +93,13 @@ export function reduce(items: ChatItem[], event: AgentEvent): ChatItem[] {
       ]
     case 'notice':
       return [...items, notice(event.text, event.level)]
+    case 'compaction':
+      return [
+        ...items,
+        notice(
+          `Conversación compactada (${event.tokensBefore} tokens resumidos)`,
+        ),
+      ]
     case 'session_loaded':
       return itemsFromMessages(event.messages)
     case 'done':
````

### `src/session/compaction.test.ts` (nuevo)

````ts
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigSchema } from '../core/config.ts'
import type { AgentEvent } from '../core/events.ts'
import { messageText, userMessage, type Message } from '../core/types.ts'
import { Harness } from '../harness.ts'
import { MockProvider } from '../providers/mock.ts'
import { splitPoint } from './compaction.ts'
import { SessionStore } from './store.ts'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kyubi-compaction-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

// Mock que responde "RESUMEN" cuando le piden resumir y repite lo demás
const provider = () =>
  new MockProvider((req) => {
    if (req.system.includes('resume conversaciones')) return { text: 'RESUMEN' }
    const last = req.messages.at(-1)!
    return { text: `respuesta a ${messageText(last)}` }
  })

function harness(threshold: number) {
  return new Harness({
    // El mock tiene una ventana de 100k tokens: con threshold 0.001 se compacta enseguida
    config: ConfigSchema.parse({
      provider: 'mock',
      compaction: { threshold, keepLast: 2 },
    }),
    cwd: dir,
    provider: provider(),
  })
}

async function say(h: Harness, text: string): Promise<AgentEvent[]> {
  const events = await Array.fromAsync(
    h.submit(text, new AbortController().signal),
  )
  await h.flush()
  return events
}

test('splitPoint nunca separa un tool_use de su tool_result', () => {
  const messages: Message[] = [
    userMessage('a'),
    {
      id: '2',
      role: 'assistant',
      content: [{ type: 'tool_use', id: 't', name: 'x', input: {} }],
    },
    {
      id: '3',
      role: 'user',
      content: [{ type: 'tool_result', toolUseId: 't', content: '' }],
    },
    { id: '4', role: 'assistant', content: [{ type: 'text', text: 'fin' }] },
  ]
  // Los 2 últimos empezarían en un tool_result: no hay prompt del usuario después
  expect(splitPoint(messages, 2)).toBe(4)
  expect(splitPoint([...messages, userMessage('b')], 1)).toBe(4)
})

test('compacta sola al pasar el umbral y sigue la conversación', async () => {
  const h = harness(0.001)
  await say(h, 'uno')
  await say(h, 'dos')
  const events = await say(h, 'tres')
  expect(events.some((e) => e.type === 'compaction')).toBe(true)
  const texts = h.agent.messages.map(messageText)
  expect(texts[0]).toContain('RESUMEN')
  expect(texts.at(-1)).toBe('respuesta a tres')

  // Al recargar la sesión se obtiene lo mismo
  const reloaded = await SessionStore.open(h.session.path)
  expect(reloaded.messages().map(messageText)).toEqual(texts)
})

test('sin pasar el umbral no compacta', async () => {
  const h = harness(0.99)
  await say(h, 'uno')
  const events = await say(h, 'dos')
  expect(events.some((e) => e.type === 'compaction')).toBe(false)
})

test('/compact manual y rewind a antes de la compaction', async () => {
  const h = harness(0.99)
  await say(h, 'uno')
  await say(h, 'dos')
  await say(h, '/compact céntrate en los números')
  expect(messageText(h.agent.messages[0]!)).toContain('RESUMEN')

  // El historial completo sigue en el archivo: volver a "dos" lo recupera
  const dos = h.session
    .all()
    .find((e) => e.type === 'message' && messageText(e.message) === 'dos')!
  await h.rewind(dos.id, 'conversation')
  expect(h.agent.messages.map(messageText)).toEqual(['uno', 'respuesta a uno'])
})
````

## Comprueba

```bash
bun test     # 98 tests: con un umbral artificialmente bajo, la sesión se compacta sola
```

---

[← Paso 18](18-gestion-sesiones.md) · [Índice](../ROADMAP.md) · [Paso 20 →](20-hooks.md)
