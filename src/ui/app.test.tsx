import { afterEach, expect, test } from 'bun:test'
import type { AgentDefinition } from '../agents/types'
import { testRender } from '@opentui/solid'
import { ConfigSchema } from '../core/config.ts'
import { Harness } from '../harness.ts'
import { createProvider } from '../providers/index.ts'
import { MockProvider, type MockScript } from '../providers/mock.ts'
import type { SkillMeta } from '../skills/index.ts'
import { App } from './app.tsx'

type Setup = Awaited<ReturnType<typeof testRender>>
let setup: Setup | undefined
afterEach(async () => {
  await setup?.dispose()
  setup = undefined
})

async function start(
  script?: MockScript,
  skills?: SkillMeta[],
  agents?: AgentDefinition[],
) {
  const harness = new Harness({
    config: ConfigSchema.parse({ provider: 'mock' }),
    cwd: process.cwd(),
    provider: new MockProvider(script),
    skills,
    agents,
  })
  setup = await testRender(() => <App harness={harness} onExit={() => {}} />, {
    width: 80,
    height: 60,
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

test('autocompleta comandos con tab', async () => {
  const t = await start()
  await t.mockInput.typeText('/hel')
  await waitFor(t, '❯ /help')
  t.mockInput.pressTab()
  t.mockInput.pressEnter()
  // La salida de /help es larga: se comprueba la última línea, que es la que queda a la vista
  await waitFor(t, '/worktree [merge]')
})

const skills = [
  {
    name: 'commit-style',
    description: 'Cómo escribir commits',
    path: '/no-existe/SKILL.md',
    source: 'project' as const,
  },
]

test('el menú de / se recorre con las flechas y enter ejecuta el comando', async () => {
  const t = await start()
  await send(t, 'echo: antes')
  await waitFor(t, 'La tool devolvió: antes')
  await t.mockInput.typeText('/')
  await waitFor(t, '❯ /agents')
  t.mockInput.pressArrow('down')
  await waitFor(t, '❯ /clear')
  t.mockInput.pressArrow('down')
  await waitFor(t, '❯ /compact')
  t.mockInput.pressArrow('up')
  t.mockInput.pressEnter()
  // La pantalla se queda vacía: la conversación es nueva
  await Bun.sleep(80)
  await t.renderOnce()
  expect(t.captureCharFrame()).not.toContain('La tool devolvió')
})

test('esc cierra el menú de /', async () => {
  const t = await start()
  await t.mockInput.typeText('/')
  await waitFor(t, '❯ /agents')
  t.mockInput.pressEscape()
  await Bun.sleep(80)
  await t.renderOnce()
  expect(t.captureCharFrame()).not.toContain('❯ /agents')
})

test('enter en un comando con argumento obligatorio solo lo escribe', async () => {
  const t = await start()
  await t.mockInput.typeText('/ren')
  await waitFor(t, '❯ /rename')
  t.mockInput.pressEnter()
  await t.mockInput.typeText('mi sesión')
  t.mockInput.pressEnter()
  await waitFor(t, 'Sesión renombrada: mi sesión')
})

test('/models abre un modal con buscador y cambia de provider y modelo', async () => {
  const t = await start()
  const model = createProvider('openai').models()[1]!
  await send(t, '/models')
  const frame = await waitFor(t, 'Elegir modelo')
  expect(frame).toContain('openai')
  expect(frame).toContain('mock')
  await t.mockInput.typeText(model.name)
  await waitFor(t, `❯ ${model.name}`)
  t.mockInput.pressEnter()
  await waitFor(t, `· openai/${model.id}`)
})

test('el modal se cierra con esc sin cambiar nada', async () => {
  const t = await start()
  await send(t, '/model')
  await waitFor(t, 'Elegir modelo')
  t.mockInput.pressEscape()
  await Bun.sleep(80)
  await t.renderOnce()
  const frame = t.captureCharFrame()
  expect(frame).not.toContain('Elegir modelo')
  expect(frame).toContain('· mock/')
})

test('/skills abre un modal y deja la skill escrita en la caja', async () => {
  const t = await start(undefined, skills)
  await send(t, '/skills')
  await waitFor(t, '❯ commit-style')
  t.mockInput.pressEnter()
  await waitFor(t, '/commit-style')
  await t.mockInput.typeText('para el login')
  await waitFor(t, '/commit-style para el login')
})

const reviewer = {
  name: 'revisor',
  description: 'Revisa cambios',
  mode: 'primary' as const,
  permissionMode: 'plan' as const,
  systemPrompt: 'Eres un revisor.',
  source: 'project' as const,
}

test('tab alterna el agente principal', async () => {
  const t = await start(undefined, undefined, [reviewer])
  await waitFor(t, 'kyubi · kyubi · mock/mock')
  t.mockInput.pressTab()
  const frame = await waitFor(t, 'kyubi · revisor · mock/mock')
  expect(frame).toContain('modo plan')
  t.mockInput.pressTab()
  expect(await waitFor(t, 'kyubi · kyubi · mock/mock')).toContain('modo normal')
})

test('/agents abre el modal y cambia de agente', async () => {
  const t = await start(undefined, undefined, [reviewer])
  await send(t, '/agents')
  await waitFor(t, 'Elegir agente')
  await t.mockInput.typeText('revi')
  await waitFor(t, '❯ revisor')
  t.mockInput.pressEnter()
  await waitFor(t, 'kyubi · revisor · mock/mock')
})
