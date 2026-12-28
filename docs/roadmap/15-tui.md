[← Paso 14](14-web.md) · [Índice](../ROADMAP.md) · [Paso 16 →](16-comandos.md)

# Paso 15 — La TUI

*Fase D — Interfaz*

**Objetivo**: la experiencia de uso. La TUI no contiene lógica: pinta el estado y llama a métodos del `Harness`.

- **`ui/store.ts`**: `reduce(items, evento) → items` es una **función pura** que convierte los eventos del agente en lo que se pinta (`ChatItem`). Se testea sin pintar nada. El store no guarda `Message[]` (eso es del agente), sino lo que ve el usuario.
- **`ui/app.tsx`**: un `for await` sobre `harness.submit(...)` aplica `reduce` a cada evento y abre los diálogos cuando llega un `permission_request` o un `question_request`.
- **Componentes**: `ChatItemView` (cada tipo de item; el texto del asistente se pinta con el `<markdown>` de OpenTUI, que soporta streaming), `OptionList` (lista navegable con flechas, reutilizada por todos los diálogos), `PermissionDialog` y `QuestionDialog`.

Atajos: Enter envía, Shift+Enter salto de línea, Esc cancela, Shift+Tab cambia el modo de permisos, Ctrl+O expande los detalles, Ctrl+C cancela, limpia o sale.

`<Index>` (en vez de `<For>`) mantiene cada componente asociado a su posición: cuando llega un trozo de texto, el item del asistente se actualiza en vez de recrearse.

## Instala

No hay dependencias nuevas en este paso.

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `bunfig.toml` (archivo completo)

````toml
preload = ["@opentui/solid/preload"]

# Los tests de la TUI también necesitan el plugin de Solid
[test]
preload = ["@opentui/solid/preload"]

[fmt]
semi = false
singleQuote = true
````

### `src/harness.ts` (cambios)

````diff
@@ -10,7 +10,7 @@ import {
 } from './core/config.ts'
 import { buildSystemPrompt } from './core/context.ts'
 import type { AgentEvent } from './core/events.ts'
-import { Permissions } from './core/permissions.ts'
+import { Permissions, type PermissionMode } from './core/permissions.ts'
 import { findModel, type ModelInfo, type Provider } from './core/provider.ts'
 import { TaskStore } from './core/tasks.ts'
 import { ToolRegistry } from './core/tools.ts'
@@ -90,6 +90,20 @@ export class Harness {
     })
   }
 
+  // Mensaje escrito mientras el agente trabaja: se entrega al final del turno
+  enqueue(text: string): void {
+    this.agent.enqueue(text)
+  }
+
+  // default → acceptEdits → plan → default (shift+tab en la TUI)
+  cycleMode(): PermissionMode {
+    const modes: PermissionMode[] = ['default', 'acceptEdits', 'plan']
+    const next =
+      modes[(modes.indexOf(this.permissions.mode) + 1) % modes.length]!
+    this.permissions.mode = next
+    return next
+  }
+
   // Lo que pasa cuando el usuario envía un mensaje
   async *submit(text: string, signal: AbortSignal): AsyncIterable<AgentEvent> {
     for await (const event of this.agent.run(text, signal)) {
````

### `src/ui/app.tsx` (archivo completo)

````tsx
// La TUI. Solo pinta el estado y llama a métodos del Harness: toda la lógica
// vive en el core, así que cualquier cosa de aquí también se puede hacer en headless.
import { SyntaxStyle, type TextareaRenderable } from '@opentui/core'
import { render, useKeyboard, useRenderer } from '@opentui/solid'
import { createSignal, For, Index, Show } from 'solid-js'
import type { PermissionRequest } from '../core/permissions.ts'
import type { QuestionRequest } from '../core/questions.ts'
import type { Task } from '../core/tasks.ts'
import { formatTokens } from '../core/usage.ts'
import { Harness } from '../harness.ts'
import { ChatItemView } from './components/chat-item.tsx'
import { PermissionDialog } from './components/permission-dialog.tsx'
import { QuestionDialog } from './components/question-dialog.tsx'
import { notice, reduce, type ChatItem } from './store.ts'
import { theme } from './theme.ts'

type Dialog =
  | { kind: 'permission'; request: PermissionRequest }
  | { kind: 'question'; request: QuestionRequest }

export function App(props: { harness: Harness; onExit: () => void }) {
  const harness = props.harness
  const renderer = useRenderer()
  const syntaxStyle = SyntaxStyle.fromStyles(
    {
      default: { fg: theme.text },
      'markup.heading': { fg: theme.accent, bold: true },
      'markup.strong': { bold: true },
      'markup.italic': { italic: true },
      'markup.raw': { fg: theme.warning },
      'markup.link': { fg: theme.accent, underline: true },
    },
    renderer.nativeScene,
  )

  const [items, setItems] = createSignal<ChatItem[]>([])
  const [busy, setBusy] = createSignal(false)
  const [dialog, setDialog] = createSignal<Dialog | null>(null)
  const [tasks, setTasks] = createSignal<Task[]>([])
  const [queued, setQueued] = createSignal<string[]>([])
  const [mode, setMode] = createSignal(harness.permissions.mode)
  const [expanded, setExpanded] = createSignal(false)
  const [usage, setUsage] = createSignal('')

  let editor: TextareaRenderable | undefined
  let controller: AbortController | undefined

  const add = (item: ChatItem) => setItems((prev) => [...prev, item])

  async function submit() {
    const text = editor?.plainText.trim()
    if (!text) return
    editor?.setText('')
    if (busy()) {
      // El agente está trabajando: el mensaje se le entrega al final del turno
      harness.enqueue(text)
      setQueued((prev) => [...prev, text])
      return
    }
    await runAgent(text)
  }

  async function runAgent(text: string) {
    setBusy(true)
    controller = new AbortController()
    try {
      for await (const event of harness.submit(text, controller.signal)) {
        setItems((prev) => reduce(prev, event))
        switch (event.type) {
          case 'permission_request':
            setDialog({ kind: 'permission', request: event.request })
            break
          case 'question_request':
            setDialog({ kind: 'question', request: event.request })
            break
          case 'tasks_updated':
            setTasks(event.tasks)
            break
          case 'usage':
            updateUsage()
            break
          case 'message_added':
            // Un mensaje en cola ya se ha entregado: se quita de la lista
            if (event.message.role === 'user') {
              const delivered = event.message.content.map((b) =>
                b.type === 'text' ? b.text : '',
              )
              setQueued((prev) => prev.filter((q) => !delivered.includes(q)))
            }
            break
        }
      }
    } catch (error) {
      add(notice(String(error), 'error'))
    } finally {
      setBusy(false)
      setDialog(null)
    }
  }

  function updateUsage() {
    const context = harness.usage.context(harness.model)
    const { total } = harness.usage
    setUsage(
      `${context.percent}% contexto · ↑${formatTokens(total.inputTokens)} ↓${formatTokens(total.outputTokens)}`,
    )
  }

  useKeyboard((key) => {
    if (key.ctrl && key.name === 'c') {
      key.preventDefault()
      if (busy()) controller?.abort()
      else if (editor?.plainText.length) editor.setText('')
      else props.onExit()
    } else if (key.name === 'escape' && busy() && !dialog()) {
      key.preventDefault()
      controller?.abort()
    } else if (key.name === 'tab' && key.shift) {
      key.preventDefault()
      setMode(harness.cycleMode())
    } else if (key.ctrl && key.name === 'o') {
      key.preventDefault()
      setExpanded((value) => !value)
    }
  })

  const permissionRequest = () => {
    const d = dialog()
    return d?.kind === 'permission' ? d.request : undefined
  }
  const questionRequest = () => {
    const d = dialog()
    return d?.kind === 'question' ? d.request : undefined
  }

  const modeLabel = () =>
    mode() === 'plan'
      ? 'modo plan'
      : mode() === 'acceptEdits'
        ? 'aceptar ediciones'
        : 'modo normal'

  // La columna ocupa toda la pantalla: el scrollbox crece (flexGrow) y el resto
  // no se encoge (flexShrink={0}); si no, Yoga lo aplasta cuando falta espacio
  return (
    <box flexDirection="column" width="100%" height="100%" padding={1}>
      <text fg={theme.accent} flexShrink={0}>
        kyubi · {harness.provider.id}/{harness.model.id} · {harness.cwd}
      </text>

      <scrollbox flexGrow={1} stickyScroll stickyStart="bottom" marginTop={1}>
        <Index each={items()}>
          {(item) => (
            <ChatItemView
              item={item}
              expanded={expanded()}
              syntaxStyle={syntaxStyle}
            />
          )}
        </Index>
        <Show when={busy() && !dialog()}>
          <text fg={theme.muted}>⋯ trabajando (Esc para cancelar)</text>
        </Show>
      </scrollbox>

      <Show when={tasks().some((task) => task.status !== 'completed')}>
        <box
          flexDirection="column"
          flexShrink={0}
          borderStyle="single"
          borderColor={theme.border}
          paddingX={1}
        >
          <For each={tasks()}>
            {(task) => (
              <text
                fg={task.status === 'in_progress' ? theme.warning : theme.muted}
              >
                {task.status === 'completed'
                  ? '☒'
                  : task.status === 'in_progress'
                    ? '◼'
                    : '☐'}{' '}
                {task.subject}
              </text>
            )}
          </For>
        </box>
      </Show>

      <For each={queued()}>
        {(text) => <text fg={theme.muted}>⏳ en cola: {text}</text>}
      </For>

      {/* keyed: cada petición nueva monta un diálogo nuevo (con su estado limpio) */}
      <Show when={permissionRequest()} keyed>
        {(request: PermissionRequest) => (
          <PermissionDialog request={request} onDone={() => setDialog(null)} />
        )}
      </Show>
      <Show when={questionRequest()} keyed>
        {(request: QuestionRequest) => (
          <QuestionDialog request={request} onDone={() => setDialog(null)} />
        )}
      </Show>

      <box
        borderStyle="rounded"
        borderColor={dialog() ? theme.border : theme.accent}
        flexShrink={0}
        paddingX={1}
      >
        <textarea
          ref={(node) => {
            editor = node
          }}
          focused={!dialog()}
          width="100%"
          minHeight={1}
          maxHeight={8}
          placeholder={
            busy() ? 'Escribe para añadir a la cola…' : 'Escribe tu mensaje…'
          }
          keyBindings={[
            { name: 'return', shift: true, action: 'newline' },
            { name: 'return', action: 'submit' },
          ]}
          onSubmit={submit}
        />
      </box>

      <box
        flexDirection="row"
        justifyContent="space-between"
        gap={2}
        flexShrink={0}
      >
        <text fg={mode() === 'default' ? theme.muted : theme.warning}>
          {modeLabel()} (shift+tab) · ctrl+o detalles · ctrl+c salir
        </text>
        <text fg={theme.muted}>{usage()}</text>
      </box>
    </box>
  )
}

export async function startTui(): Promise<void> {
  const harness = await Harness.create(process.cwd())
  let renderer: { destroy(): void } | undefined
  await render(
    () => {
      renderer = useRenderer()
      return (
        <App
          harness={harness}
          onExit={() => {
            renderer?.destroy()
            process.exit(0)
          }}
        />
      )
    },
    {
      exitOnCtrlC: false,
      exitSignals: ['SIGTERM', 'SIGHUP'],
      useKittyKeyboard: {},
    },
  )
}
````

### `src/ui/store.ts` (nuevo)

````ts
// Estado de la TUI derivado de los eventos del agente.
// `reduce` es una función pura: (items, evento) → items nuevos. Así se puede
// testear sin pintar nada, y la TUI solo tiene que dibujar `items`.
import type { AgentEvent } from '../core/events.ts'
import { newId } from '../core/types.ts'

export type ChatItem =
  | { kind: 'user'; id: string; text: string }
  | { kind: 'assistant'; id: string; text: string; streaming: boolean }
  | { kind: 'thinking'; id: string; text: string }
  | {
      kind: 'tool'
      id: string // = toolUseId
      name: string
      input: unknown
      status: 'running' | 'done' | 'error'
      result?: string
      agentId: string
    }
  | { kind: 'notice'; id: string; level: 'info' | 'error'; text: string }

export function reduce(items: ChatItem[], event: AgentEvent): ChatItem[] {
  switch (event.type) {
    case 'message_added': {
      if (event.message.role !== 'user') return items
      // Los mensajes del usuario (incluidos los que estaban en cola)
      const texts = event.message.content.filter(
        (block) => block.type === 'text',
      )
      return [
        ...items,
        ...texts.map((block): ChatItem => ({
          kind: 'user',
          id: newId(),
          text: block.text,
        })),
      ]
    }
    case 'text_delta': {
      const last = items.at(-1)
      if (last?.kind === 'assistant' && last.streaming) {
        return replaceLast(items, { ...last, text: last.text + event.text })
      }
      return [
        ...items,
        { kind: 'assistant', id: newId(), text: event.text, streaming: true },
      ]
    }
    case 'thinking_delta': {
      const last = items.at(-1)
      if (last?.kind === 'thinking') {
        return replaceLast(items, { ...last, text: last.text + event.text })
      }
      return [...items, { kind: 'thinking', id: newId(), text: event.text }]
    }
    case 'tool_start':
      return [
        ...items,
        {
          kind: 'tool',
          id: event.toolUseId,
          name: event.name,
          input: event.input,
          status: 'running',
          agentId: event.agentId,
        },
      ]
    case 'tool_end':
      return items.map((item) =>
        item.kind === 'tool' && item.id === event.toolUseId
          ? {
              ...item,
              status: event.isError ? 'error' : 'done',
              result: event.result,
            }
          : item,
      )
    case 'turn_end':
      return items.map((item) =>
        item.kind === 'assistant' && item.streaming
          ? { ...item, streaming: false }
          : item,
      )
    case 'error':
      return [
        ...items,
        {
          kind: 'notice',
          id: newId(),
          level: event.retryable ? 'info' : 'error',
          text: event.retryable ? `Reintentando: ${event.error}` : event.error,
        },
      ]
    case 'done':
      if (event.reason === 'aborted') return [...items, notice('Cancelado')]
      if (event.reason === 'max_turns') {
        return [
          ...items,
          notice(
            'Se alcanzó el máximo de turnos. Escribe "continúa" para seguir.',
          ),
        ]
      }
      return items
    default:
      return items
  }
}

export function notice(
  text: string,
  level: 'info' | 'error' = 'info',
): ChatItem {
  return { kind: 'notice', id: newId(), level, text }
}

function replaceLast(items: ChatItem[], item: ChatItem): ChatItem[] {
  return [...items.slice(0, -1), item]
}

// Resumen de una línea del input de una tool, para mostrarlo junto a su nombre
export function summarizeInput(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>
  const pick =
    name === 'bash'
      ? i.command
      : (i.path ?? i.pattern ?? i.url ?? i.query ?? i.subject ?? i.prompt)
  const text = typeof pick === 'string' ? pick : JSON.stringify(input)
  const oneLine = text.replaceAll('\n', ' ')
  return oneLine.length > 80 ? `${oneLine.slice(0, 79)}…` : oneLine
}
````

### `src/ui/theme.ts` (nuevo)

````ts
// Colores de la TUI en un solo sitio
export const theme = {
  accent: '#7dcfff',
  user: '#9ece6a',
  muted: '#737aa2',
  text: '#c0caf5',
  warning: '#e0af68',
  error: '#f7768e',
  success: '#9ece6a',
  border: '#3b4261',
  selected: '#bb9af7',
}
````

### `src/ui/components/chat-item.tsx` (nuevo)

````tsx
// Cómo se pinta cada tipo de ChatItem
import type { SyntaxStyle } from '@opentui/core'
import { TextAttributes } from '@opentui/core'
import { Match, Show, Switch, type Accessor } from 'solid-js'
import { summarizeInput, type ChatItem } from '../store.ts'
import { theme } from '../theme.ts'

const COLLAPSED_LINES = 3

export function ChatItemView(props: {
  item: Accessor<ChatItem>
  expanded: boolean
  syntaxStyle: SyntaxStyle
}) {
  return (
    <box flexDirection="column" marginBottom={1}>
      <Switch>
        <Match when={asKind(props.item(), 'user')}>
          {(item: Accessor<Item<'user'>>) => (
            <text fg={theme.user} attributes={TextAttributes.BOLD}>
              {'> '}
              {item().text}
            </text>
          )}
        </Match>
        <Match when={asKind(props.item(), 'assistant')}>
          {(item: Accessor<Item<'assistant'>>) => (
            <markdown
              content={item().text}
              streaming={item().streaming}
              syntaxStyle={props.syntaxStyle}
              fg={theme.text}
            />
          )}
        </Match>
        <Match when={asKind(props.item(), 'thinking')}>
          {(item: Accessor<Item<'thinking'>>) => (
            <text fg={theme.muted} attributes={TextAttributes.ITALIC}>
              ✻ {props.expanded ? item().text.trim() : firstLine(item().text)}
            </text>
          )}
        </Match>
        <Match when={asKind(props.item(), 'tool')}>
          {(item: Accessor<Item<'tool'>>) => (
            <ToolView item={item()} expanded={props.expanded} />
          )}
        </Match>
        <Match when={asKind(props.item(), 'notice')}>
          {(item: Accessor<Item<'notice'>>) => (
            <text fg={item().level === 'error' ? theme.error : theme.muted}>
              {item().level === 'error' ? '✗ ' : '· '}
              {item().text}
            </text>
          )}
        </Match>
      </Switch>
    </box>
  )
}

function ToolView(props: {
  item: Extract<ChatItem, { kind: 'tool' }>
  expanded: boolean
}) {
  const icon = () =>
    props.item.status === 'running'
      ? '⋯'
      : props.item.status === 'error'
        ? '✗'
        : '✓'
  const color = () =>
    props.item.status === 'running'
      ? theme.warning
      : props.item.status === 'error'
        ? theme.error
        : theme.success
  const result = () => {
    const lines = (props.item.result ?? '').trimEnd().split('\n')
    const max = props.expanded ? 40 : COLLAPSED_LINES
    const shown = lines.slice(0, max).join('\n')
    return lines.length > max
      ? `${shown}\n… ${lines.length - max} líneas más (ctrl+o)`
      : shown
  }
  return (
    <box flexDirection="column">
      <box flexDirection="row">
        <text fg={color()}>{icon()} </text>
        <text attributes={TextAttributes.BOLD}>{props.item.name} </text>
        <text fg={theme.muted}>
          {summarizeInput(props.item.name, props.item.input)}
        </text>
      </box>
      <Show when={props.item.result}>
        <box paddingLeft={2}>
          <text fg={props.item.status === 'error' ? theme.error : theme.muted}>
            {result()}
          </text>
        </box>
      </Show>
    </box>
  )
}

type Item<K extends ChatItem['kind']> = Extract<ChatItem, { kind: K }>

// Para <Match>: devuelve el item si es del tipo pedido (y TypeScript lo estrecha)
function asKind<K extends ChatItem['kind']>(item: ChatItem, kind: K) {
  return item.kind === kind ? (item as Item<K>) : undefined
}

function firstLine(text: string): string {
  const lines = text.trim().split('\n')
  return lines.length > 1 ? `${lines[0]} …` : (lines[0] ?? '')
}
````

### `src/ui/components/option-list.tsx` (nuevo)

````tsx
// Lista de opciones navegable con el teclado: ↑/↓ para moverse, espacio para
// marcar (si es multiselección), Enter para confirmar y Esc para cancelar.
import { useKeyboard } from '@opentui/solid'
import { createSignal, For, Show } from 'solid-js'
import { theme } from '../theme.ts'

export type Option = { label: string; description?: string }

export function OptionList(props: {
  options: Option[]
  multiSelect?: boolean
  onConfirm: (indexes: number[]) => void
  onCancel: () => void
}) {
  const [cursor, setCursor] = createSignal(0)
  const [marked, setMarked] = createSignal<Set<number>>(new Set())

  useKeyboard((key) => {
    const count = props.options.length
    if (key.name === 'up') setCursor((c) => (c - 1 + count) % count)
    else if (key.name === 'down') setCursor((c) => (c + 1) % count)
    else if (key.name === 'space' && props.multiSelect) {
      setMarked((prev) => {
        const next = new Set(prev)
        if (next.has(cursor())) next.delete(cursor())
        else next.add(cursor())
        return next
      })
    } else if (key.name === 'return') {
      const chosen =
        props.multiSelect && marked().size ? [...marked()].sort() : [cursor()]
      props.onConfirm(chosen)
    } else if (key.name === 'escape') props.onCancel()
    else return
    key.preventDefault()
  })

  return (
    <box flexDirection="column">
      <For each={props.options}>
        {(option, index) => {
          const active = () => index() === cursor()
          const mark = () =>
            props.multiSelect ? (marked().has(index()) ? '[x] ' : '[ ] ') : ''
          return (
            <box flexDirection="column">
              <text fg={active() ? theme.selected : theme.text}>
                {active() ? '❯ ' : '  '}
                {mark()}
                {option.label}
              </text>
              <Show when={option.description}>
                <text fg={theme.muted}>
                  {'    '}
                  {option.description}
                </text>
              </Show>
            </box>
          )
        }}
      </For>
    </box>
  )
}
````

### `src/ui/components/permission-dialog.tsx` (nuevo)

````tsx
import type { PermissionRequest } from '../../core/permissions.ts'
import { summarizeInput } from '../store.ts'
import { theme } from '../theme.ts'
import { OptionList } from './option-list.tsx'

const answers = ['allow_once', 'allow_always', 'deny'] as const

export function PermissionDialog(props: {
  request: PermissionRequest
  onDone: () => void
}) {
  const what = () =>
    props.request.target ??
    summarizeInput(props.request.toolName, props.request.input)
  const respond = (answer: (typeof answers)[number]) => {
    props.request.respond(answer)
    props.onDone()
  }
  return (
    <box
      flexDirection="column"
      flexShrink={0}
      borderStyle="rounded"
      borderColor={theme.warning}
      padding={1}
    >
      <text fg={theme.warning}>
        ¿Permitir {props.request.toolName}: {what()}?
      </text>
      <OptionList
        options={[
          { label: 'Sí' },
          {
            label: 'Sí, y no volver a preguntar',
            description: `${props.request.toolName}(${props.request.target ?? ''})`,
          },
          { label: 'No (Esc)' },
        ]}
        onConfirm={([index]) => respond(answers[index ?? 2]!)}
        onCancel={() => respond('deny')}
      />
    </box>
  )
}
````

### `src/ui/components/question-dialog.tsx` (nuevo)

````tsx
// Muestra las preguntas de la tool `question` una a una. La última opción,
// "Otro", deja escribir una respuesta libre.
import type { TextareaRenderable } from '@opentui/core'
import { createSignal, Show } from 'solid-js'
import type { QuestionAnswer, QuestionRequest } from '../../core/questions.ts'
import { theme } from '../theme.ts'
import { OptionList } from './option-list.tsx'

export function QuestionDialog(props: {
  request: QuestionRequest
  onDone: () => void
}) {
  const [index, setIndex] = createSignal(0)
  const [writing, setWriting] = createSignal(false)
  const answers: QuestionAnswer[] = []
  let input: TextareaRenderable | undefined

  const current = () => props.request.questions[index()]!
  const next = (answer: QuestionAnswer) => {
    answers.push(answer)
    setWriting(false)
    if (index() + 1 < props.request.questions.length) setIndex(index() + 1)
    else {
      props.request.respond(answers)
      props.onDone()
    }
  }
  const cancel = () => {
    props.request.respond(null)
    props.onDone()
  }

  return (
    <box
      flexDirection="column"
      flexShrink={0}
      borderStyle="rounded"
      borderColor={theme.accent}
      padding={1}
    >
      <text fg={theme.muted}>
        [{current().header}] {index() + 1}/{props.request.questions.length}
      </text>
      <text fg={theme.accent}>{current().question}</text>
      <Show
        when={writing()}
        fallback={
          <OptionList
            options={[
              ...current().options,
              { label: 'Otro (escribir respuesta)' },
            ]}
            multiSelect={current().multiSelect}
            onConfirm={(indexes) => {
              if (indexes.includes(current().options.length)) setWriting(true)
              else {
                const selected = indexes.map((i) => current().options[i]!.label)
                next({ question: current().question, selected })
              }
            }}
            onCancel={cancel}
          />
        }
      >
        <textarea
          ref={(node) => {
            input = node
          }}
          focused
          height={1}
          placeholder="Escribe tu respuesta y pulsa Enter"
          keyBindings={[{ name: 'return', action: 'submit' }]}
          onSubmit={() =>
            next({
              question: current().question,
              selected: [],
              other: input?.plainText.trim(),
            })
          }
        />
      </Show>
    </box>
  )
}
````

### `src/ui/app.test.tsx` (nuevo)

````tsx
import { afterEach, expect, test } from 'bun:test'
import { testRender } from '@opentui/solid'
import { ConfigSchema } from '../core/config.ts'
import { Harness } from '../harness.ts'
import { MockProvider, type MockScript } from '../providers/mock.ts'
import { App } from './app.tsx'

type Setup = Awaited<ReturnType<typeof testRender>>
let setup: Setup | undefined
afterEach(async () => {
  await setup?.dispose()
  setup = undefined
})

async function start(script?: MockScript) {
  const harness = new Harness({
    config: ConfigSchema.parse({ provider: 'mock' }),
    cwd: process.cwd(),
    provider: new MockProvider(script),
  })
  setup = await testRender(() => <App harness={harness} onExit={() => {}} />, {
    width: 80,
    height: 30,
  })
  await setup.renderOnce()
  return setup
}

// Espera a que el texto aparezca en pantalla (la respuesta llega en streaming)
async function waitFor(t: Setup, text: string) {
  for (let i = 0; i < 50; i++) {
    await Bun.sleep(20)
    await t.renderOnce()
    if (t.captureCharFrame().includes(text)) return t.captureCharFrame()
  }
  throw new Error(`No apareció "${text}":\n${t.captureCharFrame()}`)
}

async function send(t: Setup, text: string) {
  await t.mockInput.typeText(text)
  t.mockInput.pressEnter()
}

test('envía un mensaje y muestra la respuesta y las tools', async () => {
  const t = await start()
  await send(t, 'echo: hola tui')
  const frame = await waitFor(t, 'La tool devolvió: hola tui')
  expect(frame).toContain('> echo: hola tui')
  expect(frame).toContain('✓ echo')
})

test('pide permiso y ejecuta la tool al aceptar', async () => {
  const t = await start([
    { toolCalls: [{ name: 'bash', input: { command: 'echo desde-bash' } }] },
    { text: 'comando ejecutado' },
  ])
  await send(t, 'ejecuta algo')
  await waitFor(t, '¿Permitir bash: echo desde-bash?')
  t.mockInput.pressEnter() // "Sí" es la primera opción
  const frame = await waitFor(t, 'comando ejecutado')
  expect(frame).toContain('desde-bash')
})

test('responde a una pregunta con las flechas', async () => {
  const question = {
    question: '¿Qué framework?',
    header: 'Tests',
    options: [{ label: 'bun' }, { label: 'vitest' }],
  }
  const t = await start([
    { toolCalls: [{ name: 'question', input: { questions: [question] } }] },
    { text: 'listo' },
  ])
  await send(t, 'añade tests')
  await waitFor(t, '❯ bun')
  t.mockInput.pressArrow('down')
  await waitFor(t, '❯ vitest')
  t.mockInput.pressEnter()
  // El resultado de la tool muestra la respuesta elegida
  const frame = await waitFor(t, 'listo')
  expect(frame).toContain('"¿Qué framework?" → vitest')
})

test('shift+tab cambia el modo de permisos', async () => {
  const t = await start()
  t.mockInput.pressTab({ shift: true })
  expect(await waitFor(t, 'aceptar ediciones')).toContain('aceptar ediciones')
})
````

### `src/ui/store.test.ts` (nuevo)

````ts
import { expect, test } from 'bun:test'
import type { AgentEvent, AgentEventBody } from '../core/events.ts'
import { reduce, summarizeInput, type ChatItem } from './store.ts'

const ev = (body: AgentEventBody): AgentEvent => ({ ...body, agentId: 'main' })
const apply = (events: AgentEventBody[]) =>
  events.map(ev).reduce(reduce, [] as ChatItem[])

test('el texto en streaming se acumula en un solo item', () => {
  const items = apply([
    {
      type: 'message_added',
      message: {
        id: '1',
        role: 'user',
        content: [{ type: 'text', text: 'hola' }],
      },
    },
    { type: 'text_delta', text: 'Ho' },
    { type: 'text_delta', text: 'la' },
    { type: 'turn_end', turn: 1, stopReason: 'end_turn' },
  ])
  expect(items).toMatchObject([
    { kind: 'user', text: 'hola' },
    { kind: 'assistant', text: 'Hola', streaming: false },
  ])
})

test('las tools pasan de running a done/error', () => {
  const items = apply([
    { type: 'tool_start', toolUseId: 't1', name: 'read', input: { path: 'a' } },
    {
      type: 'tool_start',
      toolUseId: 't2',
      name: 'bash',
      input: { command: 'x' },
    },
    {
      type: 'tool_end',
      toolUseId: 't2',
      name: 'bash',
      result: 'mal',
      isError: true,
      durationMs: 1,
    },
    {
      type: 'tool_end',
      toolUseId: 't1',
      name: 'read',
      result: 'ok',
      isError: false,
      durationMs: 1,
    },
  ])
  expect(items).toMatchObject([
    { kind: 'tool', id: 't1', status: 'done', result: 'ok' },
    { kind: 'tool', id: 't2', status: 'error', result: 'mal' },
  ])
})

test('el texto después de una tool empieza un item nuevo', () => {
  const items = apply([
    { type: 'text_delta', text: 'antes' },
    { type: 'tool_start', toolUseId: 't1', name: 'read', input: {} },
    { type: 'text_delta', text: 'después' },
  ])
  expect(items.map((i) => i.kind)).toEqual(['assistant', 'tool', 'assistant'])
})

test('cancelar añade un aviso', () => {
  expect(apply([{ type: 'done', reason: 'aborted' }])).toMatchObject([
    { kind: 'notice', text: 'Cancelado' },
  ])
})

test('summarizeInput', () => {
  expect(summarizeInput('bash', { command: 'ls -la' })).toBe('ls -la')
  expect(summarizeInput('read', { path: 'src/a.ts' })).toBe('src/a.ts')
  expect(summarizeInput('otra', { a: 1 })).toBe('{"a":1}')
})
````

## Comprueba

```bash
bun test            # 76 tests: incluye la TUI con el renderer de pruebas de OpenTUI
bun run dev         # con el provider de tu config
```

## Para entender (y trampas)

- **`[test] preload` en `bunfig.toml`**: sin el plugin de Solid, `bun test` carga la versión de servidor de Solid, en la que las señales no son reactivas, y la TUI no se actualiza en los tests.
- Si un panel aparece "aplastado" o con el texto superpuesto, falta `flexShrink={0}`: el `scrollbox` crece con `flexGrow` y Yoga encoge el resto cuando no hay sitio.
- Los diálogos usan `<Show when={...} keyed>`: cada petición nueva monta un diálogo nuevo con su estado limpio.

---

[← Paso 14](14-web.md) · [Índice](../ROADMAP.md) · [Paso 16 →](16-comandos.md)
