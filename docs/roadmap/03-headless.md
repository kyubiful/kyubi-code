[← Paso 2](02-provider.md) · [Índice](../ROADMAP.md) · [Paso 4 →](04-tools.md)

# Paso 3 — Modo headless

*Fase A — Núcleo*

**Objetivo**: poder probar todo sin la TUI.

`kyubi -p "prompt"` ejecuta el prompt e imprime la respuesta en streaming. Este modo será tu test end-to-end durante todo el proyecto: cada feature nueva debe poder usarse desde aquí. Si algo solo funciona en la TUI, la lógica está mal ubicada.

- `src/providers/index.ts` es el registro de providers: el resto del código pide uno por su id (`createProvider('mock')`).
- `src/headless.ts` consume el stream y escribe el texto en stdout.
- `src/cli.ts` usa `parseArgs` de `node:util` para leer los flags.

## Instala

No hay dependencias nuevas en este paso.

## Código

Archivo completo: créalo o reemplaza el que tengas. Cambios: aplica el diff (líneas con `+` se añaden, con `-` se quitan, el resto es contexto para ubicarte).

### `src/cli.ts` (archivo completo)

````ts
#!/usr/bin/env bun
// Entrypoint de kyubi: TUI por defecto, headless con -p.
import { parseArgs } from 'node:util'

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    print: { type: 'string', short: 'p' },
    provider: { type: 'string', default: 'mock' },
    model: { type: 'string', short: 'm' },
    help: { type: 'boolean', short: 'h' },
  },
  allowPositionals: true,
})

if (values.help) {
  console.log(`Uso: kyubi [opciones]

  -p, --print <prompt>    Modo headless: ejecuta el prompt e imprime la respuesta
      --provider <id>     Provider a usar (por defecto: mock)
  -m, --model <id>        Modelo a usar
  -h, --help              Muestra esta ayuda`)
  process.exit(0)
}

try {
  if (values.print !== undefined) {
    const { runHeadless } = await import('./headless.ts')
    await runHeadless({
      prompt: values.print,
      provider: values.provider,
      model: values.model,
    })
  } else {
    // La TUI usa JSX de Solid, que necesita un plugin de Bun. bunfig.toml lo carga con
    // `preload`, pero solo cuando ejecutas desde la carpeta del proyecto. Registrándolo
    // aquí y cargando la TUI con import() dinámico, `kyubi` funciona desde cualquier carpeta.
    await import('@opentui/solid/preload')
    const { startTui } = await import('./ui/app.tsx')
    await startTui()
  }
} catch (error) {
  console.error(`Error: ${error instanceof Error ? error.message : error}`)
  process.exit(1)
}
````

### `src/headless.ts` (nuevo)

````ts
// Modo headless: `kyubi -p "prompt"`. Sin TUI, imprime en stdout.
// Es el test e2e manual de todo el proyecto.
import { createProvider } from './providers/index.ts'
import { userMessage } from './core/types.ts'

export type HeadlessOptions = {
  prompt: string
  provider: string
  model?: string
}

export async function runHeadless(opts: HeadlessOptions): Promise<void> {
  const provider = createProvider(opts.provider)
  const model = opts.model ?? provider.models()[0]!.id
  const controller = new AbortController()
  process.once('SIGINT', () => controller.abort())

  const events = provider.stream(
    { model, system: '', messages: [userMessage(opts.prompt)], tools: [] },
    controller.signal,
  )
  for await (const ev of events) {
    if (ev.type === 'text_delta') process.stdout.write(ev.text)
  }
  process.stdout.write('\n')
}
````

### `src/providers/index.ts` (nuevo)

````ts
// Registro de providers: el resto del código pide un provider por su id.
import type { Provider } from '../core/provider.ts'
import { MockProvider } from './mock.ts'

export const providerIds = ['mock'] as const

export function createProvider(id: string): Provider {
  switch (id) {
    case 'mock':
      return new MockProvider(undefined, 20)
    default:
      throw new Error(
        `Provider desconocido: ${id}. Disponibles: ${providerIds.join(', ')}`,
      )
  }
}
````

## Comprueba

```bash
bun src/cli.ts -p "hola"                  # → Hola, soy el mock. Has dicho: hola
bun src/cli.ts -p hola --provider foo     # → Error: Provider desconocido: foo...
bun src/cli.ts --help
```

## Para entender (y trampas)

- El mock tiene un pequeño retraso entre trozos (`createProvider` le pasa 20 ms) para que veas el streaming.

---

[← Paso 2](02-provider.md) · [Índice](../ROADMAP.md) · [Paso 4 →](04-tools.md)
