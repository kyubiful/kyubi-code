[← Índice](../ROADMAP.md) · [Índice](../ROADMAP.md) · [Paso 2 →](02-provider.md)

# Paso 1 — Reestructurar el proyecto y definir los tipos

*Fase A — Núcleo*

**Objetivo**: separar la UI del núcleo y fijar el vocabulario interno con el que hablará todo el harness.

Hasta ahora `src/index.tsx` era toda la aplicación. A partir de aquí:

- `src/cli.ts` es el punto de entrada (`kyubi`). De momento solo arranca la TUI.
- `src/ui/app.tsx` es la TUI que ya tenías, convertida en una función `startTui()`.
- `src/core/types.ts` define los mensajes y bloques de contenido. **Ningún provider ni la UI definen estos tipos**: los providers traducen desde y hacia ellos.

### Por qué el formato interno es propio

Cada API representa el mismo tool call de forma distinta:

```ts
// OpenAI (Responses API): items sueltos y argumentos como string JSON
{ type: "function_call", call_id: "call_abc", name: "read", arguments: "{\"path\":\"a.ts\"}" }
{ type: "function_call_output", call_id: "call_abc", output: "contenido..." }

// Anthropic (Messages API): bloques dentro de mensajes y el input ya como objeto
{ role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "read", input: { path: "a.ts" } }] }
{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "contenido..." }] }
```

Si el formato interno fuera el de OpenAI, todo el loop, las sesiones y la UI quedarían escritos en "idioma OpenAI", y añadir Claude obligaría a reescribir el núcleo. Con un formato propio, cada provider solo necesita dos funciones de traducción (lo verás en los pasos 6 y 26).

### Por qué cada mensaje tiene `id`

Las sesiones (paso 17), el rewind y el fork (paso 18), los checkpoints de archivos y la propia TUI apuntan a "un mensaje concreto". Ponerlo ahora cuesta una línea (`crypto.randomUUID()`, global en Bun); añadirlo en el paso 17 obligaría a tocar todos los sitios que crean mensajes. Ojo: no es el id del tool call (`toolu_1`, `call_abc`), que lo genera el provider. El `id` del mensaje es tuyo y nunca se envía al modelo.

### `providerData`

Algunos providers devuelven datos opacos que hay que reenviarles tal cual en el siguiente turno: OpenAI lo hace con el razonamiento cifrado y Anthropic con la firma del thinking. El núcleo los guarda en `providerData` sin mirarlos; solo el provider que los creó los interpreta.

### `export` e `import type`

Tu `tsconfig.json` tiene `"moduleDetection": "force"` (cada archivo es un módulo: lo que no exportas no existe fuera) y `"verbatimModuleSyntax": true` (lo que es solo un tipo se importa con `import type`). Por eso verás siempre `export type` y `import type { Message } from './types.ts'`.

**Antes de empezar**: si en el paso anterior creaste `src/core/provider.ts`, bórralo; lo escribirás entero en el paso 2. `src/index.tsx` ya no debe existir (la TUI pasa a `src/ui/app.tsx`).

## Instala

No hay dependencias nuevas en este paso.

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `bunfig.toml` (archivo completo)

````toml
preload = ["@opentui/solid/preload"]

[fmt]
semi = false
singleQuote = true
````

### `package.json` (archivo completo)

````json
{
  "name": "kyubi-code",
  "module": "src/cli.ts",
  "type": "module",
  "private": true,
  "bin": {
    "kyubi": "src/cli.ts"
  },
  "scripts": {
    "dev": "bun --watch src/cli.ts",
    "start": "bun src/cli.ts",
    "test": "bun test",
    "typecheck": "bun check"
  },
  "devDependencies": {
    "@types/bun": "latest"
  },
  "peerDependencies": {
    "typescript": "^7"
  },
  "dependencies": {
    "@opentui/core": "^0.7.0",
    "@opentui/solid": "^0.7.0",
    "solid-js": "^1.9.17"
  }
}
````

### `src/cli.ts` (archivo completo)

````ts
#!/usr/bin/env bun
// Entrypoint de kyubi.
//
// La TUI usa JSX de Solid, que necesita un plugin de Bun. bunfig.toml lo carga con
// `preload`, pero solo cuando ejecutas desde la carpeta del proyecto. Registrándolo
// aquí y cargando la TUI con import() dinámico, `kyubi` funciona desde cualquier carpeta.
await import('@opentui/solid/preload')
const { startTui } = await import('./ui/app.tsx')
await startTui()
````

### `src/env.d.ts` (archivo completo)

````ts
// Declaraciones para módulos que no traen tipos.

// Script de @opentui/solid que registra el plugin de JSX (ver src/cli.ts)
declare module '@opentui/solid/preload'
````

### `src/core/types.ts` (archivo completo)

````ts
// Vocabulario interno del harness. Ningún provider ni la UI definen estos tipos:
// los providers traducen desde/hacia ellos.

// Datos opacos que un provider necesita recibir de vuelta en el siguiente turno
// (razonamiento cifrado de OpenAI, firma del thinking de Anthropic...)
export type ProviderData = { provider: string; data: unknown }

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | {
      type: 'tool_result'
      toolUseId: string
      content: string
      isError?: boolean
    }
  | { type: 'thinking'; text: string; providerData?: ProviderData }

export type Message = {
  id: string
  role: 'user' | 'assistant'
  content: ContentBlock[]
}

export type Usage = {
  inputTokens: number
  outputTokens: number
  cachedTokens?: number
}

export function newId(): string {
  return crypto.randomUUID()
}

export function userMessage(text: string): Message {
  return { id: newId(), role: 'user', content: [{ type: 'text', text }] }
}

// Texto visible de un mensaje (sin tools ni thinking)
export function messageText(message: Message): string {
  return message.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
}
````

### `src/ui/app.tsx` (archivo completo)

````tsx
import { render, useKeyboard, useRenderer } from '@opentui/solid'
import { createSignal, For } from 'solid-js'
import type { TextareaRenderable } from '@opentui/core'

interface Message {
  message: string
  timestamp: Date
}

export const App = () => {
  const renderer = useRenderer()

  const [messages, setMessages] = createSignal<Message[]>([])

  let editor: TextareaRenderable | undefined

  useKeyboard((event) => {
    if (event.ctrl && event.name === 'c') {
      event.preventDefault()
      if (editor?.plainText.length) {
        editor?.setText('')
      } else {
        renderer.destroy()
      }
    }
  })

  const handleSubmit = () => {
    const value = editor?.plainText.trim()

    if (!value) return

    setMessages((prev) => [
      ...prev,
      {
        message: value,
        timestamp: new Date(),
      },
    ])

    editor?.setText('')
  }

  return (
    <box flexDirection="column" width="100%" height="100%" padding={1} gap={1}>
      {/* Cabecera */}
      <text fg="cyan">Hello, KyubiCode!</text>

      {/* Mensajes: ocupan el espacio disponible */}
      <scrollbox flexGrow={1} stickyScroll stickyStart="bottom">
        <For each={messages()}>
          {(message) => (
            <box flexDirection="column" marginBottom={1}>
              <text fg="green">
                {'>'} {message.message}
              </text>
              <text fg="gray">{message.timestamp.toLocaleTimeString()}</text>
            </box>
          )}
        </For>
      </scrollbox>

      {/* Input: siempre debajo */}
      <box borderStyle="double" flexShrink={0} padding={1}>
        <textarea
          ref={(node) => {
            editor = node
          }}
          focused
          width="100%"
          height={1}
          placeholder="Escribe tu mensaje..."
          keyBindings={[
            {
              name: 'return',
              shift: true,
              action: 'newline',
            },
            {
              name: 'return',
              action: 'submit',
            },
          ]}
          onSubmit={handleSubmit}
        />
      </box>

      <text fg="gray">
        Enter: Enviar | Shift+Enter: Nueva línea | Ctrl+C: Limpiar/Salir
      </text>
    </box>
  )
}

export async function startTui() {
  await render(App, {
    exitOnCtrlC: false,
    exitSignals: ['SIGTERM', 'SIGHUP'],
    useKittyKeyboard: {},
  })
}
````

## Comprueba

```bash
bun check          # sin errores
bun run dev        # la TUI arranca igual que antes (Ctrl+C dos veces para salir)
```

## Para entender (y trampas)

- La sección `[fmt]` de `bunfig.toml` hace que `bun fmt` use comillas simples y sin punto y coma, como el resto del código. Ejecuta `bun fmt src` cuando quieras ordenar el formato.
- `"bin": { "kyubi": "src/cli.ts" }` en `package.json` permite instalarlo como comando con `bun link`. Por eso `cli.ts` carga el plugin de Solid él mismo: `bunfig.toml` solo se aplica cuando ejecutas desde la carpeta del proyecto.

---

[← Índice](../ROADMAP.md) · [Índice](../ROADMAP.md) · [Paso 2 →](02-provider.md)
