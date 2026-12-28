[← Paso 12](12-contexto.md) · [Índice](../ROADMAP.md) · [Paso 14 →](14-web.md)

# Paso 13 — Tools de interacción: question y tasks

*Fase C — Agente útil*

**Objetivo**: que el agente pueda preguntarte cuando tenga dudas y que planifique tareas largas mostrando su progreso.

Son tools que no tocan el sistema, sino al usuario o el estado del harness:

- **`question`**: preguntas de opción múltiple. Reutiliza el patrón de los permisos (evento `question_request` con `respond`) y la misma cola de diálogos. `ToolContext` gana `ask.question(...)`; si nadie puede responder (`--no-interactive`), `ask` no existe y la tool le dice al modelo que decida solo.
- **`task_create` / `task_update` / `task_list`**: una lista de tareas con dependencias (`blockedBy`) y responsable (`owner`, el `agentId` que la empieza). `TaskStore` valida las reglas: no se empieza una tarea bloqueada y cada agente tiene como mucho una en curso. Cada cambio emite `tasks_updated` mediante `ctx.emit`.
- **Recordatorio**: mientras haya tareas abiertas, `AgentOptions.reminder` añade su resumen al final de cada petición **sin guardarlo en el historial**. Va al final para no romper la caché del prefijo.

## Instala

No hay dependencias nuevas en este paso.

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `src/harness.ts` (cambios)

````diff
@@ -12,12 +12,15 @@ import { buildSystemPrompt } from './core/context.ts'
 import type { AgentEvent } from './core/events.ts'
 import { Permissions } from './core/permissions.ts'
 import { findModel, type ModelInfo, type Provider } from './core/provider.ts'
+import { TaskStore } from './core/tasks.ts'
 import { ToolRegistry } from './core/tools.ts'
 import { newId } from './core/types.ts'
 import { UsageTracker } from './core/usage.ts'
 import { createProvider } from './providers/index.ts'
 import { echoTool } from './tools/echo.ts'
 import { builtinTools } from './tools/index.ts'
+import { questionTool } from './tools/question.ts'
+import { taskTools } from './tools/tasks.ts'
 
 export type HarnessOptions = {
   config: Config
@@ -36,6 +39,7 @@ export class Harness {
   readonly permissions: Permissions
   readonly agent: Agent
   readonly usage = new UsageTracker()
+  readonly tasks = new TaskStore()
   readonly sessionId = newId()
 
   // Carga la configuración y crea el harness (lo que usan la CLI y la TUI)
@@ -60,12 +64,13 @@ export class Harness {
     // Las variables de `env` de la config llegan así a los comandos de bash
     Object.assign(process.env, this.config.env)
 
-    // echo solo hace falta para el guion por defecto del mock
-    this.tools = new ToolRegistry(
-      this.provider.id === 'mock'
-        ? [...builtinTools(), echoTool]
-        : builtinTools(),
-    )
+    this.tools = new ToolRegistry([
+      ...builtinTools(),
+      questionTool,
+      ...taskTools(this.tasks),
+      // echo solo hace falta para el guion por defecto del mock
+      ...(this.provider.id === 'mock' ? [echoTool] : []),
+    ])
     this.permissions = new Permissions(
       this.config.permissions,
       configPaths(this.cwd).local,
@@ -79,6 +84,7 @@ export class Harness {
       cwd: this.cwd,
       sessionId: this.sessionId,
       permissions: this.permissions,
+      reminder: () => this.tasks.reminder(),
     })
   }
 
````

### `src/headless.ts` (cambios)

````diff
@@ -3,6 +3,7 @@
 // redirigir la respuesta a un archivo sin mezclarla con el progreso.
 import { createInterface } from 'node:readline/promises'
 import type { PermissionMode, PermissionRequest } from './core/permissions.ts'
+import type { QuestionAnswer, QuestionRequest } from './core/questions.ts'
 import { formatTokens } from './core/usage.ts'
 import { Harness } from './harness.ts'
 
@@ -47,6 +48,14 @@ export async function runHeadless(opts: HeadlessOptions): Promise<void> {
       case 'permission_request':
         await askPermission(ev.request)
         break
+      case 'question_request':
+        await askQuestions(ev.request)
+        break
+      case 'tasks_updated':
+        console.error(
+          `Tareas: ${ev.tasks.map((t) => `${t.id}:${t.status}`).join(' ')}`,
+        )
+        break
       case 'error':
         console.error(`${ev.retryable ? 'Reintentando' : 'Error'}: ${ev.error}`)
         break
@@ -81,3 +90,31 @@ async function askPermission(request: PermissionRequest): Promise<void> {
   else if (answer === 'a') request.respond('allow_always')
   else request.respond('deny')
 }
+
+// Muestra cada pregunta con sus opciones numeradas. Se responde con números
+// separados por comas ("1" o "1,3") o con texto libre.
+async function askQuestions(request: QuestionRequest): Promise<void> {
+  const rl = createInterface({ input: process.stdin, output: process.stderr })
+  const answers: QuestionAnswer[] = []
+  for (const q of request.questions) {
+    console.error(`\n${q.question}`)
+    q.options.forEach((option, i) => {
+      const desc = option.description ? ` — ${option.description}` : ''
+      console.error(`  ${i + 1}. ${option.label}${desc}`)
+    })
+    const hint = q.multiSelect ? 'números separados por comas' : 'un número'
+    const raw = (
+      await rl.question(`Respuesta (${hint}, o escribe otra cosa): `)
+    ).trim()
+    const picked = raw
+      .split(',')
+      .map((part) => q.options[Number(part.trim()) - 1]?.label)
+    if (raw && picked.every(Boolean)) {
+      answers.push({ question: q.question, selected: picked as string[] })
+    } else {
+      answers.push({ question: q.question, selected: [], other: raw })
+    }
+  }
+  rl.close()
+  request.respond(answers)
+}
````

### `src/core/agent.ts` (cambios)

````diff
@@ -3,8 +3,9 @@ import { Channel } from './channel.ts'
 import type { AgentEvent, AgentEventBody } from './events.ts'
 import { Mutex } from './mutex.ts'
 import type { PermissionAnswer, Permissions } from './permissions.ts'
+import type { QuestionAnswer } from './questions.ts'
 import { ProviderError, type Provider, type StopReason } from './provider.ts'
-import { errorMessage, type ToolRegistry } from './tools.ts'
+import { errorMessage, type ToolContext, type ToolRegistry } from './tools.ts'
 import { newId, userMessage, type ContentBlock, type Message } from './types.ts'
 
 export type AgentOptions = {
@@ -20,6 +21,9 @@ export type AgentOptions = {
   retryBaseMs?: number // espera antes del primer reintento (los tests usan 0)
   sessionId?: string // se pasa al provider para la caché de prompts
   permissions?: Permissions // sin permisos (tests), todo se permite
+  // Texto que se añade al final de cada petición sin guardarlo en el historial
+  // (p.ej. el recordatorio de tareas abiertas)
+  reminder?: () => string | undefined
 }
 
 // Lo que la UI y los subagentes necesitan de un agente. En el paso 25 lo
@@ -125,7 +129,7 @@ export class Agent implements AgentRunner {
           {
             model: this.opts.model,
             system: this.opts.system,
-            messages: this.messages,
+            messages: this.withReminder(),
             tools: this.opts.tools.specs(),
             sessionId: this.opts.sessionId,
           },
@@ -235,11 +239,11 @@ export class Agent implements AgentRunner {
     const denied = await this.checkPermission(use, signal, emit)
     const result = denied
       ? { content: denied, isError: true }
-      : await this.opts.tools.run(use.name, use.input, {
-          cwd: this.opts.cwd,
-          signal,
-          agentId: this.id,
-        })
+      : await this.opts.tools.run(
+          use.name,
+          use.input,
+          this.toolContext(signal, emit),
+        )
 
     emit({
       type: 'tool_end',
@@ -321,6 +325,40 @@ export class Agent implements AgentRunner {
     }
   }
 
+  private toolContext(signal: AbortSignal, emit: Emit): ToolContext {
+    const interactive = this.opts.permissions?.interactive ?? true
+    return {
+      cwd: this.opts.cwd,
+      signal,
+      agentId: this.id,
+      emit,
+      ask: interactive
+        ? {
+            question: (questions) =>
+              this.dialogs.run(() =>
+                this.askUser<QuestionAnswer[] | null>(signal, null, (respond) =>
+                  emit({
+                    type: 'question_request',
+                    request: { requestId: newId(), questions, respond },
+                  }),
+                ),
+              ),
+          }
+        : undefined,
+    }
+  }
+
+  // Copia del historial con el recordatorio añadido al último mensaje del usuario
+  private withReminder(): Message[] {
+    const reminder = this.opts.reminder?.()
+    const last = this.messages.at(-1)
+    if (!reminder || last?.role !== 'user') return this.messages
+    return [
+      ...this.messages.slice(0, -1),
+      { ...last, content: [...last.content, { type: 'text', text: reminder }] },
+    ]
+  }
+
   private takeQueued(): string[] {
     const queued = this.queued
     this.queued = []
````

### `src/core/events.ts` (archivo completo)

````ts
// Todo lo que pasa dentro del agente sale como un evento. La UI, el modo headless,
// las sesiones y los tests solo escuchan eventos: ninguno conoce el loop por dentro.
import type { PermissionRequest } from './permissions.ts'
import type { StopReason } from './provider.ts'
import type { QuestionRequest } from './questions.ts'
import type { Task } from './tasks.ts'
import type { Message, Usage } from './types.ts'

export type AgentEventBody =
  | { type: 'turn_start'; turn: number }
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; text: string }
  | { type: 'tool_start'; toolUseId: string; name: string; input: unknown }
  | {
      type: 'tool_end'
      toolUseId: string
      name: string
      result: string
      isError: boolean
      durationMs: number
    }
  | { type: 'message_added'; message: Message } // las sesiones persisten escuchando esto
  | { type: 'usage'; usage: Usage }
  | { type: 'turn_end'; turn: number; stopReason: StopReason }
  | { type: 'error'; error: string; retryable: boolean }
  | { type: 'done'; reason: 'completed' | 'aborted' | 'max_turns' | 'error' }
  | { type: 'permission_request'; request: PermissionRequest } // la UI llama a request.respond()
  | { type: 'question_request'; request: QuestionRequest }
  | { type: 'tasks_updated'; tasks: Task[] }

// parentAgentId lo usan los subagentes (paso 23)
type EventBase = { agentId: string; parentAgentId?: string }

export type AgentEvent = EventBase & AgentEventBody
````

### `src/core/questions.ts` (nuevo)

````ts
// Tipos de las preguntas que el modelo puede hacer al usuario (tool `question`)
export type Question = {
  question: string // "¿Qué librería de tests uso?"
  header: string // etiqueta corta para la UI
  options: { label: string; description?: string }[] // 2-4 opciones
  multiSelect?: boolean
}

export type QuestionAnswer = {
  question: string
  selected: string[] // labels elegidos
  other?: string // texto libre si eligió "Otro"
}

export type QuestionRequest = {
  requestId: string
  questions: Question[]
  respond(answers: QuestionAnswer[] | null): void // null = cancelada
}
````

### `src/core/tasks.ts` (nuevo)

````ts
// Lista de tareas del agente. Vive en el harness (una por sesión) y la modifican
// las tools task_create / task_update.
export type TaskStatus = 'pending' | 'in_progress' | 'completed'

export type Task = {
  id: string // corto y legible ("1", "2"...): el modelo lo tiene que repetir
  subject: string
  description?: string
  status: TaskStatus
  blockedBy?: string[] // ids de otras tareas
  owner?: string // agentId (lo usan los subagentes, paso 23)
}

export class TaskStore {
  tasks: Task[] = []

  constructor(tasks: Task[] = []) {
    this.tasks = tasks
  }

  create(input: {
    subject: string
    description?: string
    blockedBy?: string[]
  }): Task {
    for (const id of input.blockedBy ?? []) this.get(id)
    const nextId = Math.max(0, ...this.tasks.map((task) => Number(task.id))) + 1
    const task: Task = { id: String(nextId), status: 'pending', ...input }
    this.tasks.push(task)
    return task
  }

  update(id: string, patch: Partial<Omit<Task, 'id'>>): Task {
    const task = this.get(id)
    const next = { ...task, ...patch }
    if (next.status !== 'pending') {
      const blockers = (next.blockedBy ?? []).filter(
        (blocker) => this.get(blocker).status !== 'completed',
      )
      if (blockers.length) {
        throw new Error(
          `La tarea ${id} está bloqueada por: ${blockers.join(', ')}`,
        )
      }
    }
    if (next.status === 'in_progress') {
      const other = this.tasks.find(
        (t) =>
          t.id !== id && t.status === 'in_progress' && t.owner === next.owner,
      )
      if (other) {
        throw new Error(
          `La tarea ${other.id} ya está en curso. Complétala antes de empezar otra.`,
        )
      }
    }
    Object.assign(task, patch)
    return task
  }

  get(id: string): Task {
    const task = this.tasks.find((t) => t.id === id)
    if (!task) throw new Error(`No existe la tarea ${id}`)
    return task
  }

  open(): Task[] {
    return this.tasks.filter((task) => task.status !== 'completed')
  }

  format(): string {
    if (!this.tasks.length) return 'No hay tareas'
    const icon = { pending: '[ ]', in_progress: '[~]', completed: '[x]' }
    return this.tasks
      .map((task) => {
        const blocked = task.blockedBy?.length
          ? ` (bloqueada por ${task.blockedBy.join(', ')})`
          : ''
        return `${icon[task.status]} ${task.id}. ${task.subject}${blocked}`
      })
      .join('\n')
  }

  // Recordatorio que se añade a cada petición mientras haya tareas abiertas
  reminder(): string | undefined {
    if (!this.open().length) return undefined
    return `<recordatorio>\nTareas actuales:\n${this.format()}\nMantén la lista al día con task_update.\n</recordatorio>`
  }
}
````

### `src/core/tools.ts` (cambios)

````diff
@@ -1,6 +1,8 @@
 // Qué es una tool, cómo se describe al modelo y cómo se ejecuta de forma segura.
 import { z } from 'zod'
+import type { AgentEventBody } from './events.ts'
 import type { ToolSpec } from './provider.ts'
+import type { Question, QuestionAnswer } from './questions.ts'
 
 export interface ToolContext {
   cwd: string
@@ -8,6 +10,10 @@ export interface ToolContext {
   agentId: string
   // write/edit avisan de cada cambio (los checkpoints del paso 18 lo usan)
   recordFileChange?(change: FileChange): void
+  // Preguntar al usuario (tool question). No existe si nadie puede responder.
+  ask?: { question(questions: Question[]): Promise<QuestionAnswer[] | null> }
+  // Emitir eventos propios (tasks_updated, eventos de subagentes...)
+  emit?(event: AgentEventBody): void
 }
 
 export type FileChange = {
````

### `src/tools/question.ts` (nuevo)

````ts
import { z } from 'zod'
import { defineTool } from '../core/tools.ts'

export const questionTool = defineTool({
  name: 'question',
  description: `Hace una o varias preguntas de opción múltiple al usuario y espera su respuesta.
Úsala cuando necesites una decisión que solo el usuario puede tomar (requisitos ambiguos,
elegir entre enfoques con trade-offs reales).
NO la uses para:
- cosas que puedes averiguar leyendo el código o la configuración del proyecto;
- decisiones con un default razonable: elige tú y explica por qué;
- pedir permiso para continuar.
El usuario siempre puede responder con texto libre ("Otro"), no hace falta que lo añadas.`,
  schema: z.object({
    questions: z
      .array(
        z.object({
          question: z.string().describe('La pregunta completa'),
          header: z
            .string()
            .max(20)
            .describe('Etiqueta muy corta (máx. 20 caracteres)'),
          options: z
            .array(
              z.object({
                label: z.string().describe('Texto de la opción (1-5 palabras)'),
                description: z
                  .string()
                  .optional()
                  .describe('Qué implica elegirla'),
              }),
            )
            .min(2)
            .max(4),
          multiSelect: z.boolean().default(false),
        }),
      )
      .min(1)
      .max(4),
  }),
  readOnly: true,
  async execute({ questions }, ctx) {
    if (!ctx.ask) {
      throw new Error(
        'No hay nadie para responder (modo no interactivo). Decide tú y explica por qué.',
      )
    }
    const answers = await ctx.ask.question(questions)
    if (!answers) throw new Error('El usuario ha cancelado la pregunta')
    return answers
      .map((answer) => {
        const chosen = [
          ...answer.selected,
          ...(answer.other ? [answer.other] : []),
        ]
        return `"${answer.question}" → ${chosen.join(', ') || '(sin respuesta)'}`
      })
      .join('\n')
  },
})
````

### `src/tools/tasks.ts` (nuevo)

````ts
// Tools para que el modelo gestione su lista de tareas
import { z } from 'zod'
import type { TaskStore } from '../core/tasks.ts'
import { defineTool, type AnyTool, type ToolContext } from '../core/tools.ts'

export function taskTools(store: TaskStore): AnyTool[] {
  // Cada cambio se notifica a la UI y a la sesión
  const changed = (ctx: ToolContext) => {
    ctx.emit?.({ type: 'tasks_updated', tasks: structuredClone(store.tasks) })
    return store.format()
  }

  const taskCreate = defineTool({
    name: 'task_create',
    description: `Crea una tarea en tu lista. Úsalo para planificar trabajo de 3 o más pasos
antes de empezar, o cuando el usuario pide varias cosas a la vez. No lo uses para tareas triviales.`,
    schema: z.object({
      subject: z
        .string()
        .describe('Qué hay que hacer, en imperativo ("Añadir tests de X")'),
      description: z.string().optional(),
      blockedBy: z
        .array(z.string())
        .optional()
        .describe('Ids de tareas que deben terminar antes'),
    }),
    readOnly: true, // no toca el sistema: no necesita permiso
    async execute(input, ctx) {
      const task = store.create(input)
      return `Tarea ${task.id} creada.\n\n${changed(ctx)}`
    },
  })

  const taskUpdate = defineTool({
    name: 'task_update',
    description: `Actualiza una tarea. Márcala in_progress al empezarla (solo una a la vez)
y completed en cuanto la termines, no al final de todo.`,
    schema: z.object({
      id: z.string(),
      status: z.enum(['pending', 'in_progress', 'completed']).optional(),
      subject: z.string().optional(),
      description: z.string().optional(),
    }),
    readOnly: true,
    async execute({ id, ...patch }, ctx) {
      // El dueño de la tarea es el agente que la empieza
      const owner = patch.status === 'in_progress' ? ctx.agentId : undefined
      store.update(id, owner ? { ...patch, owner } : patch)
      return changed(ctx)
    },
  })

  const taskList = defineTool({
    name: 'task_list',
    description: 'Muestra la lista de tareas con su estado.',
    schema: z.object({}),
    readOnly: true,
    async execute() {
      return store.format()
    },
  })

  return [taskCreate, taskUpdate, taskList]
}
````

### `src/tools/interaction.test.ts` (nuevo)

````ts
import { expect, test } from 'bun:test'
import { Agent } from '../core/agent.ts'
import type { AgentEvent } from '../core/events.ts'
import { Permissions } from '../core/permissions.ts'
import { TaskStore } from '../core/tasks.ts'
import { ToolRegistry } from '../core/tools.ts'
import { MockProvider, type MockTurn } from '../providers/mock.ts'
import { questionTool } from './question.ts'
import { taskTools } from './tasks.ts'

const question = {
  question: '¿Qué framework de tests?',
  header: 'Tests',
  options: [{ label: 'bun test' }, { label: 'vitest' }],
}

function agent(
  script: MockTurn[],
  store = new TaskStore(),
  interactive = true,
) {
  const provider = new MockProvider(script)
  const a = new Agent({
    provider,
    model: 'mock',
    tools: new ToolRegistry([questionTool, ...taskTools(store)]),
    system: '',
    cwd: '.',
    permissions: new Permissions(
      { mode: 'default', allow: [], ask: [], deny: [] },
      undefined,
      interactive,
    ),
    reminder: () => store.reminder(),
  })
  return { a, provider, store }
}

async function run(a: Agent, onEvent: (ev: AgentEvent) => void = () => {}) {
  const events: AgentEvent[] = []
  for await (const ev of a.run('añade tests', new AbortController().signal)) {
    events.push(ev)
    onEvent(ev)
  }
  return events
}

test('question: la respuesta del usuario le llega al modelo', async () => {
  const { a } = agent([
    { toolCalls: [{ name: 'question', input: { questions: [question] } }] },
    { text: 'ok' },
  ])
  await run(a, (ev) => {
    if (ev.type === 'question_request') {
      ev.request.respond([
        { question: question.question, selected: ['bun test'] },
      ])
    }
  })
  expect(a.messages[2]!.content[0]).toMatchObject({
    type: 'tool_result',
    content: '"¿Qué framework de tests?" → bun test',
    isError: false,
  })
})

test('question: si el usuario cancela, devuelve isError', async () => {
  const { a } = agent([
    { toolCalls: [{ name: 'question', input: { questions: [question] } }] },
    { text: 'ok' },
  ])
  await run(a, (ev) => {
    if (ev.type === 'question_request') ev.request.respond(null)
  })
  expect(a.messages[2]!.content[0]).toMatchObject({
    isError: true,
    content: 'Error: El usuario ha cancelado la pregunta',
  })
})

test('question: sin interactividad, el modelo debe decidir solo', async () => {
  const { a } = agent(
    [
      { toolCalls: [{ name: 'question', input: { questions: [question] } }] },
      { text: 'ok' },
    ],
    new TaskStore(),
    false,
  )
  const events = await run(a)
  expect(events.some((e) => e.type === 'question_request')).toBe(false)
  expect(a.messages[2]!.content[0]).toMatchObject({ isError: true })
})

test('tasks: crear, empezar y completar respetando dependencias', async () => {
  const { a, store, provider } = agent([
    {
      toolCalls: [
        { name: 'task_create', input: { subject: 'Escribir tests' } },
        {
          name: 'task_create',
          input: { subject: 'Ejecutarlos', blockedBy: ['1'] },
        },
      ],
    },
    {
      toolCalls: [
        { name: 'task_update', input: { id: '2', status: 'in_progress' } },
      ],
    },
    {
      toolCalls: [
        { name: 'task_update', input: { id: '1', status: 'in_progress' } },
      ],
    },
    {
      toolCalls: [
        { name: 'task_update', input: { id: '1', status: 'completed' } },
      ],
    },
    { text: 'hecho' },
  ])
  const events = await run(a)
  // La tarea 2 está bloqueada por la 1
  expect(a.messages[4]!.content[0]).toMatchObject({ isError: true })
  expect(store.tasks.map((t) => t.status)).toEqual(['completed', 'pending'])
  expect(store.tasks[0]!.owner).toBe('main')
  expect(events.filter((e) => e.type === 'tasks_updated').length).toBe(4)
  // Mientras había tareas abiertas, cada petición llevaba el recordatorio
  const lastRequest = provider.requests.at(-1)!
  expect(JSON.stringify(lastRequest.messages.at(-1))).toContain('recordatorio')
  // ...pero no se guarda en el historial
  expect(JSON.stringify(a.messages)).not.toContain('recordatorio')
})

test('TaskStore: solo una tarea en curso por agente', () => {
  const store = new TaskStore()
  store.create({ subject: 'a' })
  store.create({ subject: 'b' })
  store.update('1', { status: 'in_progress', owner: 'main' })
  expect(() =>
    store.update('2', { status: 'in_progress', owner: 'main' }),
  ).toThrow('ya está en curso')
  expect(() =>
    store.update('2', { status: 'in_progress', owner: 'sub' }),
  ).not.toThrow()
})
````

## Comprueba

```bash
bun test            # 63 tests
bun src/cli.ts -p "quiero añadir tests al proyecto, pregúntame lo que necesites" --provider openai
```

## Para entender (y trampas)

- Si el modelo pregunta demasiado, el problema está en la `description` de la tool: explica cuándo **no** usarla. La de `question` ya lo hace.

---

[← Paso 12](12-contexto.md) · [Índice](../ROADMAP.md) · [Paso 14 →](14-web.md)
