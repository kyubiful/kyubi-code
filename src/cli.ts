#!/usr/bin/env bun
// Entrypoint del harness. TUI por defecto, headless con -p.
import { parseArgs } from 'node:util'
import type { PermissionMode } from './core/permissions'

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    prompt: { type: 'string', short: 'p' },
    provider: { type: 'string' },
    model: { type: 'string', short: 'm' },
    mode: { type: 'string' },
    agent: { type: 'string' },
    continue: { type: 'boolean', short: 'c' },
    resume: { type: 'string', short: 'r' },
    worktree: { type: 'string', short: 'w' },
    'no-interactive': { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
  allowPositionals: true,
})

if (values.help) {
  console.log(`Uso: kyubi [opciones]
        kyubi login <provider>
        kyubi logout <provider>
        kyubi sessions [rm <id>]

  -p, --prompt <prompt>   Modo headless: ejecuta el prompt e imprime la respuesta
      --provider <id>     Provider a usar (por defecto: el de la config)
  -m, --model <id>        Modelo a usar
      --mode <modo>       Modo de permisos: default, acceptEdits o plan
      --agent <nombre>    Agente principal (por defecto: defaultAgent de la config)
  -c  --continue          Retoma la última sesión de este proyecto
  -r  --resume <id>       Retoma una sesión concreta (vale el comienzo del id)
  -w  --worktree <nombre> Trabaja en un git worktree aislado (.kyubi/worktrees/<nombre>)
      --no-interactive    No preguntar permisos (lo que haya que preguntar se deniega)
  -h, --help              Muestra esta ayuda`)
  process.exit(0)
}

const resume = values.resume ?? (values.continue ? 'latest' : undefined)

try {
  if (values.worktree !== undefined) {
    // Todo lo demás usa process.cwd(): basta con movernos al worktree
    const { createWorktree } = await import('./core/worktree')
    const worktree = await createWorktree(process.cwd(), values.worktree)
    process.chdir(worktree.path)
    console.error(`Worktree: ${worktree.path} (rama ${worktree.branch})`)
  }
  const [command, arg] = positionals
  if (command === 'login') {
    if (!arg) throw new Error('Uso: kyubi login <provider>')
    const { loginProvider } = await import('./providers/index')
    await loginProvider(arg)
    console.log(`Sesión iniciada en ${arg}`)
  } else if (command === 'logout') {
    if (!arg) throw new Error('Uso: kyubi logout <provider>')
    const { removeCredential } = await import('./core/auth-store')
    const removed = await removeCredential(arg)
    const { forgetModels } = await import('./core/model-cache')
    await forgetModels(arg)
    console.log(
      removed ? `Sesión cerrada en ${arg}` : `No había sesión en ${arg}`,
    )
  } else if (command === 'sessions') {
    const { deleteSession, listSessions } = await import('./session/manager')
    if (arg === 'rm') {
      const id = positionals[2]
      if (!id) throw new Error('Uso: kyubi sessions rm <id>')
      console.log(`Borrada: ${await deleteSession(process.cwd(), id)}`)
    } else {
      for (const session of await listSessions(process.cwd())) {
        const date = new Date(session.updatedAt).toLocaleString()
        console.log(`${session.id.slice(0, 8)} ${date} ${session.title}`)
      }
    }
  } else if (command) {
    throw new Error(`Comando desconocido: ${command}. Usa kyubi --help`)
  } else if (values.prompt !== undefined) {
    const { runHeadless } = await import('./headless.ts')
    await runHeadless({
      prompt: values.prompt,
      provider: values.provider,
      model: values.model,
      mode: parseMode(values.mode),
      agent: values.agent,
      interactive: !values['no-interactive'],
      resume,
    })
  } else {
    // Inicia la TUI
    await import('@opentui/solid/preload')
    const { startTui } = await import('./ui/app.tsx')

    await startTui({
      resume,
      agent: values.agent,
      overrides: {
        provider: values.provider,
        model: values.model,
        permissions: { mode: parseMode(values.mode) },
      },
    })
  }
} catch (error) {
  console.error(`Error: ${error instanceof Error ? error.message : error}`)
  process.exit(1)
}

function parseMode(mode: string | undefined): PermissionMode | undefined {
  if (mode === undefined) return undefined
  if (mode === 'default' || mode === 'acceptEdits' || mode === 'plan')
    return mode
  throw new Error(`Modo desconocido: ${mode}. Usa default, acceptEdits o plan`)
}
