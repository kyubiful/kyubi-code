[← Paso 24](24-worktrees.md) · [Índice](../ROADMAP.md) · [Paso 24c →](24c-agentes-principales.md)

# Paso 24b — Menú de `/` y modales

*Fase F — Orquestación (ampliación)*

**Objetivo**: que los comandos se descubran sin saberse sus nombres, al estilo de opencode.

- **Menú de `/`** (`ui/components/command-menu.tsx`): al escribir `/` aparece la lista de comandos. ↑/↓ mueven, `Tab` completa, `Enter` ejecuta y `Esc` cierra. El foco sigue en la caja de texto, así que las teclas se interceptan en `app.tsx` (`menuKey`) antes de que las vea el editor.
- **Modal con buscador** (`ui/components/select-dialog.tsx`): sustituye a la lista de antes. Lo usan `/model`, `/skills`, `/resume` y `/rewind`. Las opciones pueden agruparse (`group`) y marcar la que está en uso (`current`).
- **`/model`** (o `/models`) lista los modelos de todos los providers, agrupados, y cambia también de provider.
- **`/skills`** deja `/nombre ` escrito en la caja, para que añadas instrucciones antes de enviar. Para eso hay un evento nuevo, `prefill`.
- **Los comandos no saben de la interfaz**: `harness.picker` indica si hay quien pinte modales. En headless (`-p`) siguen imprimiendo texto.

## Instala

No hay dependencias nuevas en este paso.

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `src/commands/types.ts` (cambios)

````diff
@@ -1,3 +1,4 @@
+import type { SelectOption } from '../core/events.ts'
 import type { Harness } from '../harness.ts'
 
 export type CommandContext = {
@@ -5,10 +6,8 @@ export type CommandContext = {
   harness: Harness
   print(text: string, level?: 'info' | 'error'): void // la TUI y el headless lo pintan distinto
   // Pide al usuario que elija una opción (devuelve su índice, o null si cancela)
-  select(
-    title: string,
-    options: { label: string; description?: string }[],
-  ): Promise<number | null>
+  select(title: string, options: SelectOption[]): Promise<number | null>
+  prefill(text: string): void // deja texto en la caja (solo la TUI)
 }
 
 export type CommandResult =
@@ -17,6 +16,7 @@ export type CommandResult =
 
 export type Command = {
   name: string
+  aliases?: string[] // otros nombres: /models = /model
   description: string
   argsHint?: string // "<modelo>", para el autocompletado
   source: 'builtin' | 'user' | 'project'
````

### `src/commands/index.ts` (cambios)

````diff
@@ -14,7 +14,10 @@ export class CommandRegistry {
   }
 
   get(name: string): Command | undefined {
-    return this.commands.get(name)
+    return (
+      this.commands.get(name) ??
+      this.list().find((command) => command.aliases?.includes(name))
+    )
   }
 
   list(): Command[] {
@@ -25,7 +28,11 @@ export class CommandRegistry {
 
   // Comandos que empiezan por lo que el usuario lleva escrito (para autocompletar)
   complete(prefix: string): Command[] {
-    return this.list().filter((command) => command.name.startsWith(prefix))
+    return this.list().filter((command) =>
+      [command.name, ...(command.aliases ?? [])].some((name) =>
+        name.startsWith(prefix),
+      ),
+    )
   }
 }
 
````

### `src/commands/builtin.ts` (cambios)

````diff
@@ -8,7 +8,7 @@ import {
 } from '../core/worktree.ts'
 import type { PermissionMode } from '../core/permissions.ts'
 import { messageText } from '../core/types.ts'
-import { providerIds } from '../providers/index.ts'
+import { createProvider, providerIds } from '../providers/index.ts'
 import { resolve } from 'node:path'
 import { checkpointsAfter, type RewindMode } from '../session/checkpoints.ts'
 import {
@@ -50,10 +50,39 @@ export function builtinCommands(): Command[] {
     },
     {
       name: 'model',
+      aliases: ['models'],
       description: 'Muestra o cambia el modelo (provider/modelo o modelo)',
       argsHint: '[provider/modelo]',
       source: 'builtin',
-      async run({ args, harness, print }) {
+      async run({ args, harness, print, select }) {
+        if (!args && harness.picker) {
+          // Los del provider en uso y los del resto (el mock solo si es el actual)
+          const providers = [
+            harness.provider,
+            ...providerIds
+              .filter((id) => id !== 'mock' && id !== harness.provider.id)
+              .map(createProvider),
+          ]
+          const choices = providers.flatMap((provider) =>
+            provider.models().map((model) => ({ provider, model })),
+          )
+          const index = await select(
+            'Elegir modelo',
+            choices.map(({ provider, model }) => ({
+              label: model.name,
+              description: model.id,
+              group: provider.id,
+              current:
+                provider.id === harness.provider.id &&
+                model.id === harness.model.id,
+            })),
+          )
+          if (index === null) return handled
+          const { provider, model } = choices[index]!
+          harness.switchModel(`${provider.id}/${model.id}`)
+          print(`Modelo: ${provider.id}/${model.id}`)
+          return handled
+        }
         if (!args) {
           const models = harness.provider
             .models()
@@ -71,6 +100,28 @@ export function builtinCommands(): Command[] {
         return handled
       },
     },
+    {
+      name: 'skills',
+      description: 'Elige una skill',
+      source: 'builtin',
+      async run({ harness, print, select, prefill }) {
+        const { skills } = harness
+        if (!skills.length) {
+          print('No hay skills (se cargan de .kyubi/skills y ~/.kyubi/skills)')
+          return handled
+        }
+        if (!harness.picker) {
+          print(skills.map((s) => `/${s.name} - ${s.description}`).join('\n'))
+          return handled
+        }
+        const index = await select(
+          'Skills',
+          skills.map((s) => ({ label: s.name, description: s.description })),
+        )
+        if (index !== null) prefill(`/${skills[index]!.name} `)
+        return handled
+      },
+    },
     {
       name: 'mode',
       description: 'Cambia el modo de permisos',
````

### `src/core/events.ts` (cambios)

````diff
@@ -39,12 +39,20 @@ export type AgentEventBody =
     }
   | { type: 'file_changed'; change: FileChange } // write/edit: se guarda como checkpoint
   | { type: 'select_request'; request: SelectRequest } // un /comando pide elegir algo
+  | { type: 'prefill'; text: string } // un /comando deja texto en la caja
+
+// Elegir una opción de la lista (lo usan /resume, /rewind...)
+export type SelectOption = {
+  label: string
+  description?: string
+  group?: string // cabecera bajo la que se agrupa (p.ej. el provider)
+  current?: boolean // la que está en uso: el cursor empieza en ella
+}
 
-// Elegir una opción de una lista (lo usan /resume, /rewind...)
 export type SelectRequest = {
   requestId: string
   title: string
-  options: { label: string; description?: string }[]
+  options: SelectOption[]
   respond(index: number | null): void // null = cancelado
 }
 
````

### `src/harness.ts` (cambios)

````diff
@@ -190,6 +190,7 @@ export class Harness {
       configPaths(this.cwd).local,
       opts.interactive ?? true,
     )
+    this.skills = opts.skills ?? []
     this.commands = new CommandRegistry([
       ...builtinCommands(),
       // Los comandos .md van después: si se llaman igual que una skill, ganan
@@ -217,6 +218,10 @@ export class Harness {
     }
   }
 
+  // La interfaz puede mostrar modales (la TUI). Sin ellos, los comandos imprimen texto
+  picker = false
+  readonly skills: SkillMeta[]
+
   // Carpeta en la que trabaja ahora el agente principal
   get workdir(): string {
     return this.worktree?.path ?? this.cwd
@@ -629,6 +634,7 @@ export class Harness {
         args,
         harness: this,
         print: (text, level = 'info') => emit({ type: 'notice', level, text }),
+        prefill: (text) => emit({ type: 'prefill', text }),
         select: (title, options) => {
           if (!this.permissions.interactive) return Promise.resolve(null)
           const { promise, resolve } = Promise.withResolvers<number | null>()
````

### `src/ui/truncate.ts` (nuevo)

````ts
// Deja un texto en una sola línea de como mucho `max` caracteres
export function truncate(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ')
  return line.length > max ? `${line.slice(0, Math.max(0, max - 1))}…` : line
}
````

### `src/ui/theme.ts` (cambios)

````diff
@@ -1,4 +1,22 @@
 // Colores de la TUI en un solo sitio
+
+export interface ThemeColors {
+  accent: string
+  user: string
+  muted: string
+  text: string
+  warning: string
+  error: string
+  success: string
+  border: string
+  selected: string
+  background: string // fondo general de la app
+  backgroundPanel: string // paneles y recuadros (diálogos, cabecera)
+  backgroundHighlight: string // elemento seleccionado o con foco
+  foreground: string // texto principal
+  foregroundDim: string // texto secundario, un paso por encima de `muted`
+}
+
 export const theme = {
   accent: '#7dcfff',
   user: '#9ece6a',
@@ -8,5 +26,10 @@ export const theme = {
   error: '#f7768e',
   success: '#9ece6a',
   border: '#3b4261',
+  background: '#1a1b26',
+  backgroundPanel: '#16161e',
+  backgroundHighlight: '#292e42',
+  foreground: '#c0caf5',
+  foregroundDim: '#a9b1d6',
   selected: '#bb9af7',
 }
````

### `src/ui/components/command-menu.tsx` (nuevo)

````tsx
// El menú que aparece al escribir "/". El teclado lo gestiona app.tsx,
// porque el foco sigue en la caja de texto
import { useTerminalDimensions } from '@opentui/solid'
import { For } from 'solid-js'
import type { Command } from '../../commands/types.ts'
import { theme } from '../theme.ts'
import { truncate } from '../truncate.ts'

const HEIGHT = 8

export function CommandMenu(props: { commands: Command[]; cursor: number }) {
  const size = useTerminalDimensions()
  const start = () =>
    Math.max(
      0,
      Math.min(props.cursor - HEIGHT / 2, props.commands.length - HEIGHT),
    )

  return (
    <box
      flexDirection="column"
      flexShrink={0}
      backgroundColor={theme.backgroundPanel}
    >
      <For each={props.commands.slice(start(), start() + HEIGHT)}>
        {(command, index) => {
          const active = () => start() + index() === props.cursor
          const name = `/${command.name}${command.argsHint ? ` ${command.argsHint}` : ''}`
          return (
            <box
              flexDirection="row"
              gap={2}
              backgroundColor={
                active() ? theme.backgroundHighlight : theme.backgroundPanel
              }
            >
              <text fg={active() ? theme.selected : theme.text}>
                {active() ? '❯ ' : '  '}
                {name}
              </text>
              <text fg={theme.muted}>
                {truncate(command.description, size().width - name.length - 8)}
              </text>
            </box>
          )
        }}
      </For>
    </box>
  )
}
````

### `src/ui/components/select-dialog.tsx` (archivo completo)

````tsx
// Modal centrado con buscador (lo usan /model, /skills, /resume, /rewind...).
// ↑/↓ para moverse, Enter para elegir y Esc para cancelar
import { useKeyboard, useTerminalDimensions } from '@opentui/solid'
import { createMemo, createSignal, For, Show } from 'solid-js'
import type { SelectOption, SelectRequest } from '../../core/events.ts'
import { theme } from '../theme.ts'
import { truncate } from '../truncate.ts'

type Match = { option: SelectOption; index: number }
type Row = { header: string } | { match: Match; position: number }

export function SelectDialog(props: {
  request: SelectRequest
  onDone: () => void
}) {
  const size = useTerminalDimensions()
  const [query, setQuery] = createSignal('')
  // Empieza en la opción actual (p.ej. el modelo en uso)
  const [cursor, setCursor] = createSignal(
    Math.max(
      0,
      props.request.options.findIndex((option) => option.current),
    ),
  )

  const matches = createMemo(() => {
    const words = query().toLowerCase().split(/\s+/).filter(Boolean)
    return props.request.options
      .map((option, index) => ({ option, index }))
      .filter(({ option }) => {
        const text = `${option.group ?? ''} ${option.label} ${option.description ?? ''}`
        return words.every((word) => text.toLowerCase().includes(word))
      })
  })

  const rows = createMemo(() =>
    matches().flatMap((match, position): Row[] => {
      const { group } = match.option
      const item: Row = { match, position }
      return group && group !== matches()[position - 1]?.option.group
        ? [{ header: group }, item]
        : [item]
    }),
  )

  const width = () => Math.min(76, size().width - 4)
  const height = () => Math.max(3, Math.min(14, size().height - 10))

  // Solo se pintan las filas que caben, con el cursor a la vista
  const visible = () => {
    const at = rows().findIndex(
      (row) => 'match' in row && row.position === cursor(),
    )
    const start = Math.max(
      0,
      Math.min(at - Math.floor(height() / 2), rows().length - height()),
    )
    return rows().slice(start, start + height())
  }

  const respond = (index: number | null) => {
    props.request.respond(index)
    props.onDone()
  }

  useKeyboard((key) => {
    const count = matches().length
    if (key.name === 'escape') respond(null)
    else if (key.name === 'return') {
      const match = matches()[cursor()]
      if (match) respond(match.index)
    } else if (key.name === 'up') {
      if (count) setCursor((c) => (c - 1 + count) % count)
    } else if (key.name === 'down') {
      if (count) setCursor((c) => (c + 1) % count)
    } else return // el resto de teclas van al buscador
    key.preventDefault()
  })

  return (
    <box
      position="absolute"
      top={0}
      left={0}
      width="100%"
      height="100%"
      justifyContent="center"
      alignItems="center"
      zIndex={10}
    >
      <box
        flexDirection="column"
        width={width()}
        backgroundColor={theme.backgroundPanel}
        borderStyle="rounded"
        borderColor={theme.accent}
        paddingX={1}
      >
        <box flexDirection="row" justifyContent="space-between">
          <text fg={theme.accent}>{props.request.title}</text>
          <text fg={theme.muted}>esc</text>
        </box>
        <box marginY={1}>
          <input
            focused
            placeholder="Buscar…"
            onInput={(value: string) => {
              setQuery(value)
              setCursor(0)
            }}
          />
        </box>
        <For each={visible()}>
          {(row) => {
            if ('header' in row)
              return <text fg={theme.warning}>{row.header}</text>
            const { option } = row.match
            const active = () => row.position === cursor()
            const label = truncate(option.label, width() - 6)
            const room = width() - 8 - label.length
            return (
              <box
                flexDirection="row"
                gap={2}
                backgroundColor={
                  active() ? theme.backgroundHighlight : theme.backgroundPanel
                }
              >
                <text fg={active() ? theme.selected : theme.text}>
                  {active() ? '❯ ' : '  '}
                  {label}
                </text>
                <Show when={option.description && room > 8}>
                  <text fg={theme.muted}>
                    {truncate(option.description!, room)}
                  </text>
                </Show>
              </box>
            )
          }}
        </For>
        <Show when={!matches().length}>
          <text fg={theme.muted}>Sin resultados</text>
        </Show>
      </box>
    </box>
  )
}
````

### `src/ui/app.tsx` (cambios)

````diff
@@ -14,6 +14,7 @@ import { ChatItemView } from './components/chat-item.tsx'
 import { PermissionDialog } from './components/permission-dialog.tsx'
 import { QuestionDialog } from './components/question-dialog.tsx'
 import { SelectDialog } from './components/select-dialog.tsx'
+import { CommandMenu } from './components/command-menu.tsx'
 import { itemsFromMessages, notice, reduce, type ChatItem } from './store.ts'
 import { theme } from './theme.ts'
 
@@ -24,6 +25,8 @@ type Dialog =
 
 export function App(props: { harness: Harness; onExit: () => void }) {
   const harness = props.harness
+  harness.picker = true // la TUI puede mostrar modales
+  const currentModel = () => `${harness.provider.id}/${harness.model.id}`
   const renderer = useRenderer()
   const syntaxStyle = SyntaxStyle.fromStyles(
     {
@@ -51,6 +54,8 @@ export function App(props: { harness: Harness; onExit: () => void }) {
   const [expanded, setExpanded] = createSignal(false)
   const [usage, setUsage] = createSignal('')
   const [suggestions, setSuggestions] = createSignal<Command[]>([])
+  const [cursor, setCursor] = createSignal(0) // fila elegida del menú de "/"
+  const [model, setModel] = createSignal(currentModel())
 
   let editor: TextareaRenderable | undefined
   let controller: AbortController | undefined
@@ -95,10 +100,15 @@ export function App(props: { harness: Harness; onExit: () => void }) {
           case 'select_request':
             setDialog({ kind: 'select', request: event.request })
             break
+          case 'prefill':
+            editor?.setText(event.text)
+            editor?.gotoBufferEnd()
+            break
           case 'tasks_updated':
             setTasks(event.tasks)
             break
           case 'session_loaded':
+            setModel(currentModel()) // /model cambia de agente
             setTasks(structuredClone(harness.tasks.tasks))
             setUsage('')
             break
@@ -135,13 +145,44 @@ export function App(props: { harness: Harness; onExit: () => void }) {
   // Autocompletado: mientras se escribe "/nom", se sugieren los comandos que encajan
   function updateSuggestions(text: string) {
     const match = /^\/(\S*)$/.exec(text)
-    setSuggestions(
-      match ? harness.commands.complete(match[1]!).slice(0, 6) : [],
-    )
+    setSuggestions(match ? harness.commands.complete(match[1]!) : [])
+    setCursor(0)
+  }
+
+  function writeCommand(command: Command) {
+    editor?.setText(`/${command.name} `)
+    editor?.gotoBufferEnd()
+    setSuggestions([])
+  }
+
+  // Teclas del menú de "/". Devuelve false si la tecla no es para él
+  function menuKey(key: { name: string; shift: boolean }): boolean {
+    const commands = suggestions()
+    const selected = commands[cursor()]
+    if (!selected || dialog()) return false
+    const count = commands.length
+    if (key.name === 'up') setCursor((c) => (c - 1 + count) % count)
+    else if (key.name === 'down') setCursor((c) => (c + 1) % count)
+    else if (key.name === 'escape') setSuggestions([])
+    else if (key.name === 'tab' && !key.shift) writeCommand(selected)
+    else if (key.name === 'return' && !key.shift) {
+      // Escrito entero: se envía como siempre
+      const typed = editor?.plainText.slice(1) ?? ''
+      if (harness.commands.get(typed) === selected) return false
+      // Si pide un argumento o admite instrucciones, solo se escribe
+      if (selected.argsHint?.startsWith('<') || selected.source !== 'builtin')
+        writeCommand(selected)
+      else {
+        editor?.setText(`/${selected.name}`)
+        void submit()
+      }
+    } else return false
+    return true
   }
 
   useKeyboard((key) => {
-    if (key.ctrl && key.name === 'c') {
+    if (menuKey(key)) key.preventDefault()
+    else if (key.ctrl && key.name === 'c') {
       key.preventDefault()
       if (busy()) controller?.abort()
       else if (editor?.plainText.length) editor.setText('')
@@ -154,11 +195,6 @@ export function App(props: { harness: Harness; onExit: () => void }) {
       const now = Date.now()
       if (now - lastEscape < 500) void runAgent('/rewind')
       lastEscape = now
-    } else if (key.name === 'tab' && !key.shift && suggestions().length) {
-      key.preventDefault()
-      editor?.setText(`/${suggestions()[0]!.name} `)
-      editor?.gotoBufferEnd()
-      setSuggestions([])
     } else if (key.name === 'tab' && key.shift) {
       key.preventDefault()
       setMode(harness.cycleMode())
@@ -193,7 +229,7 @@ export function App(props: { harness: Harness; onExit: () => void }) {
   return (
     <box flexDirection="column" width="100%" height="100%" padding={1}>
       <text fg={theme.accent} flexShrink={0}>
-        kyubi · {harness.provider.id}/{harness.model.id} · {harness.cwd}
+        kyubi · {model()} · {harness.cwd}
       </text>
 
       <scrollbox flexGrow={1} stickyScroll stickyStart="bottom" marginTop={1}>
@@ -257,6 +293,10 @@ export function App(props: { harness: Harness; onExit: () => void }) {
         )}
       </Show>
 
+      <Show when={suggestions().length && !dialog()}>
+        <CommandMenu commands={suggestions()} cursor={cursor()} />
+      </Show>
+
       <box
         borderStyle="rounded"
         borderColor={dialog() ? theme.border : theme.accent}
@@ -283,16 +323,6 @@ export function App(props: { harness: Harness; onExit: () => void }) {
         />
       </box>
 
-      <For each={suggestions()}>
-        {(command) => (
-          <text fg={theme.muted} flexShrink={0}>
-            {'  '}/{command.name}
-            {command.argsHint ? ` ${command.argsHint}` : ''} —{' '}
-            {command.description}
-          </text>
-        )}
-      </For>
-
       <box
         flexDirection="row"
         justifyContent="space-between"
````

### `src/ui/app.test.tsx` (cambios)

````diff
@@ -2,7 +2,9 @@ import { afterEach, expect, test } from 'bun:test'
 import { testRender } from '@opentui/solid'
 import { ConfigSchema } from '../core/config.ts'
 import { Harness } from '../harness.ts'
+import { createProvider } from '../providers/index.ts'
 import { MockProvider, type MockScript } from '../providers/mock.ts'
+import type { SkillMeta } from '../skills/index.ts'
 import { App } from './app.tsx'
 
 type Setup = Awaited<ReturnType<typeof testRender>>
@@ -12,11 +14,12 @@ afterEach(async () => {
   setup = undefined
 })
 
-async function start(script?: MockScript) {
+async function start(script?: MockScript, skills?: SkillMeta[]) {
   const harness = new Harness({
     config: ConfigSchema.parse({ provider: 'mock' }),
     cwd: process.cwd(),
     provider: new MockProvider(script),
+    skills,
   })
   setup = await testRender(() => <App harness={harness} onExit={() => {}} />, {
     width: 80,
@@ -90,9 +93,89 @@ test('shift+tab cambia el modo de permisos', async () => {
 test('autocompleta comandos con tab', async () => {
   const t = await start()
   await t.mockInput.typeText('/hel')
-  await waitFor(t, '/help — Lista los comandos')
+  await waitFor(t, '❯ /help')
   t.mockInput.pressTab()
   t.mockInput.pressEnter()
   // La salida de /help es larga: se comprueba la última línea, que es la que queda a la vista
   await waitFor(t, '/worktree [merge]')
 })
+
+const skills = [
+  {
+    name: 'commit-style',
+    description: 'Cómo escribir commits',
+    path: '/no-existe/SKILL.md',
+    source: 'project' as const,
+  },
+]
+
+test('el menú de / se recorre con las flechas y enter ejecuta el comando', async () => {
+  const t = await start()
+  await send(t, 'echo: antes')
+  await waitFor(t, 'La tool devolvió: antes')
+  await t.mockInput.typeText('/')
+  await waitFor(t, '❯ /clear')
+  t.mockInput.pressArrow('down')
+  await waitFor(t, '❯ /compact')
+  t.mockInput.pressArrow('up')
+  t.mockInput.pressEnter()
+  // La pantalla se queda vacía: la conversación es nueva
+  await Bun.sleep(80)
+  await t.renderOnce()
+  expect(t.captureCharFrame()).not.toContain('La tool devolvió')
+})
+
+test('esc cierra el menú de /', async () => {
+  const t = await start()
+  await t.mockInput.typeText('/')
+  await waitFor(t, '❯ /clear')
+  t.mockInput.pressEscape()
+  await Bun.sleep(80)
+  await t.renderOnce()
+  expect(t.captureCharFrame()).not.toContain('❯ /clear')
+})
+
+test('enter en un comando con argumento obligatorio solo lo escribe', async () => {
+  const t = await start()
+  await t.mockInput.typeText('/ren')
+  await waitFor(t, '❯ /rename')
+  t.mockInput.pressEnter()
+  await t.mockInput.typeText('mi sesión')
+  t.mockInput.pressEnter()
+  await waitFor(t, 'Sesión renombrada: mi sesión')
+})
+
+test('/models abre un modal con buscador y cambia de provider y modelo', async () => {
+  const t = await start()
+  const model = createProvider('openai').models()[1]!
+  await send(t, '/models')
+  const frame = await waitFor(t, 'Elegir modelo')
+  expect(frame).toContain('openai')
+  expect(frame).toContain('mock')
+  await t.mockInput.typeText(model.name)
+  await waitFor(t, `❯ ${model.name}`)
+  t.mockInput.pressEnter()
+  await waitFor(t, `kyubi · openai/${model.id}`)
+})
+
+test('el modal se cierra con esc sin cambiar nada', async () => {
+  const t = await start()
+  await send(t, '/model')
+  await waitFor(t, 'Elegir modelo')
+  t.mockInput.pressEscape()
+  await Bun.sleep(80)
+  await t.renderOnce()
+  const frame = t.captureCharFrame()
+  expect(frame).not.toContain('Elegir modelo')
+  expect(frame).toContain('kyubi · mock/')
+})
+
+test('/skills abre un modal y deja la skill escrita en la caja', async () => {
+  const t = await start(undefined, skills)
+  await send(t, '/skills')
+  await waitFor(t, '❯ commit-style')
+  t.mockInput.pressEnter()
+  await waitFor(t, '/commit-style')
+  await t.mockInput.typeText('para el login')
+  await waitFor(t, '/commit-style para el login')
+})
````

## Comprueba

```bash
bun test       # 142 tests: el menú y los modales con la TUI de pruebas
bun run dev    # escribe "/", prueba /model y /skills
```

## Para entender (y trampas)

- Con el menú abierto, `Enter` sobre un comando que pide argumento (`<...>`) o sobre uno tuyo solo lo escribe: así no se envía a medias.
- `/model` crea todos los providers para listar sus modelos. Por eso `models()` no puede necesitar login ni red: tenlo en cuenta al añadir providers.

---

[← Paso 24](24-worktrees.md) · [Índice](../ROADMAP.md) · [Paso 24c →](24c-agentes-principales.md)
