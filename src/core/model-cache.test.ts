import { expect, spyOn, test } from 'bun:test'
import { mkdir, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { AnthropicProvider } from '../providers/anthropic/index.ts'
import { ClaudeSdkProvider } from '../providers/claude-sdk.ts'
import { CopilotProvider } from '../providers/copilot/index.ts'
import { OpenAIProvider } from '../providers/openai/index.ts'
import { getCredential, setCredential } from './auth-store.ts'
import {
  cachedModels,
  forgetModels,
  refreshAllModels,
  refreshModels,
  refreshStaleModels,
} from './model-cache.ts'
import { kyubiHome } from './paths.ts'
import { findModel, type ModelInfo, type Provider } from './provider.ts'

const model = (id: string, contextWindow = 1000): ModelInfo => ({
  id,
  name: id,
  contextWindow,
  maxOutputTokens: 10,
})
const provider = (
  id: string,
  fetchModels: () => Promise<ModelInfo[]>,
): Provider => ({
  id,
  models: () => cachedModels(id, [model('a'), model('b')]),
  fetchModels,
  async *stream() {},
})

// Los tests desactivan el refresco (test-setup.ts): aquí se activa
async function withRefresh(run: () => Promise<void>) {
  delete process.env.KYUBI_MODELS_REFRESH
  try {
    await run()
  } finally {
    process.env.KYUBI_MODELS_REFRESH = 'off'
  }
}

test('sin caché se usa la lista fija; con caché, la del provider', async () => {
  const fake = provider('f1', async () => [model('z'), model('b', 2000)])
  expect(fake.models().map((m) => m.id)).toEqual(['a', 'b'])

  expect(await refreshModels(fake)).toBe(true)

  // "b" va primero porque está en la lista fija: el modelo por defecto no cambia
  // según el orden en que responda la API. "a" ya no existe y desaparece
  expect(fake.models()).toEqual([model('b', 2000), model('z')])
  await forgetModels('f1')
  expect(fake.models().map((m) => m.id)).toEqual(['a', 'b'])
})

test('un fallo o una lista vacía no tocan la caché', async () => {
  await refreshModels(provider('f2', async () => [model('z')]))
  const broken = provider('f2', async () => {
    throw new Error('sin red')
  })
  expect(await refreshModels(broken)).toBe(false)
  expect(await refreshModels(provider('f2', async () => []))).toBe(false)
  expect(broken.models().map((m) => m.id)).toEqual(['z'])
})

test('un provider que no responde no bloquea', async () => {
  const hung = provider('f3', () => new Promise(() => {}))
  expect(await refreshModels(hung, 20)).toBe(false)
})

test('solo espera a los que no tienen caché y no insiste en el mismo proceso', async () => {
  let calls = 0
  const fake = provider('f4', async () => [model(`m${++calls}`)])
  await withRefresh(async () => {
    await refreshStaleModels([fake])
    expect(fake.models()[0]!.id).toBe('m1')
    await refreshStaleModels([fake])
    expect(calls).toBe(1)
  })
})

test('anthropic: ids, límites y solo modelos utilizables', async () => {
  const info = (id: string, lifecycle: string, adaptive: boolean) => ({
    type: 'model',
    id,
    display_name: id.toUpperCase(),
    lifecycle,
    max_input_tokens: 500,
    max_tokens: 50,
    capabilities: {
      thinking: {
        supported: true,
        types: { adaptive: { supported: adaptive } },
      },
    },
  })
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      Response.json({
        data: [
          info('claude-new', 'active', true),
          info('claude-gone', 'retired', true),
          info('claude-old', 'deprecated', false),
        ],
        has_more: false,
      }),
  })
  process.env.ANTHROPIC_BASE_URL = server.url.origin
  try {
    await setCredential('anthropic', { type: 'api', key: 'k' })
    expect(
      await new AnthropicProvider().fetchModels(AbortSignal.timeout(2000)),
    ).toEqual([
      {
        id: 'claude-new',
        name: 'CLAUDE-NEW',
        contextWindow: 500,
        maxOutputTokens: 50,
        supportsThinking: true,
      },
    ])
  } finally {
    delete process.env.ANTHROPIC_BASE_URL
    server.stop(true)
  }
})

test('openai: solo los visibles, por prioridad', async () => {
  await setCredential('openai', {
    type: 'oauth',
    accessToken: 'tok',
    refreshToken: 'r',
    expiresAt: Date.now() + 3600_000,
    accountId: 'acc',
  })
  const entry = (slug: string, priority: number, visibility = 'list') => ({
    slug,
    display_name: slug.toUpperCase(),
    visibility,
    priority,
    context_window: 500,
  })
  const fetch = spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({
      models: [entry('two', 2), entry('secret', 0, 'hide'), entry('one', 1)],
    }),
  )
  try {
    const models = await new OpenAIProvider().fetchModels(
      AbortSignal.timeout(2000),
    )
    expect(models.map((m) => [m.id, m.name, m.contextWindow])).toEqual([
      ['one', 'ONE', 500],
      ['two', 'TWO', 500],
    ])
    const [url, init] = fetch.mock.calls[0]!
    expect(String(url)).toContain('/backend-api/codex/models?client_version=')
    expect(init!.headers).toMatchObject({
      authorization: 'Bearer tok',
      'chatgpt-account-id': 'acc',
    })
  } finally {
    fetch.mockRestore()
  }
})

test('copilot: nombres y límites del plan', async () => {
  await setCredential('copilot', {
    type: 'oauth',
    accessToken: 't',
    refreshToken: 'g',
    expiresAt: Date.now() + 3600_000,
  })
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      Response.json({
        data: [
          {
            id: 'claude-x',
            name: 'Claude X',
            model_picker_enabled: true,
            capabilities: {
              type: 'chat',
              limits: { max_prompt_tokens: 700, max_output_tokens: 70 },
            },
          },
          { id: 'hidden', model_picker_enabled: false },
        ],
      }),
  })
  const previous = process.env.KYUBI_COPILOT_API_URL
  process.env.KYUBI_COPILOT_API_URL = server.url.origin
  try {
    expect(
      await new CopilotProvider().fetchModels(AbortSignal.timeout(2000)),
    ).toEqual([
      {
        id: 'claude-x',
        name: 'Claude X',
        contextWindow: 700,
        maxOutputTokens: 70,
        api: 'chat',
        supportsThinking: false,
      },
    ])
  } finally {
    if (previous) process.env.KYUBI_COPILOT_API_URL = previous
    else delete process.env.KYUBI_COPILOT_API_URL
    server.stop(true)
  }
})

test('claude: pregunta al Agent SDK y cierra la sesión', async () => {
  let closed = false
  const fake = (() => ({
    supportedModels: async () => [
      { value: 'default', displayName: 'Default', description: '' },
      { value: 'sonnet', displayName: 'Sonnet 5.5', description: '' },
      { value: 'opus[1m]', displayName: 'Opus 1M', description: '' },
    ],
    close: () => {
      closed = true
    },
  })) as never
  const models = await new ClaudeSdkProvider(fake).fetchModels(
    AbortSignal.timeout(2000),
  )
  expect(models.map((m) => [m.id, m.name, m.contextWindow])).toEqual([
    ['sonnet', 'Sonnet 5.5', 200_000],
    ['opus[1m]', 'Opus 1M', 1_000_000],
  ])
  expect(closed).toBe(true)
})

test('una caché mal formada cae a la lista fija', async () => {
  const fallback = [model('a')]
  await mkdir(join(kyubiHome(), 'models'), { recursive: true })
  for (const models of [[null], [{}], [{ id: 'x' }], 'x', { length: 1 }]) {
    await Bun.write(
      join(kyubiHome(), 'models', 'bad.json'),
      JSON.stringify({ fetchedAt: Date.now(), models }),
    )
    expect(cachedModels('bad', fallback)).toEqual(fallback)
  }
})

// `kyubi logout ../auth` no puede borrar otros ficheros
test('forgetModels no borra fuera de models/', async () => {
  const victim = join(kyubiHome(), 'victim.json')
  await Bun.write(victim, '{}')
  await forgetModels('../victim')
  expect(await Bun.file(victim).exists()).toBe(true)
})

test('pasado un día vuelve a refrescar en el mismo proceso', async () => {
  let calls = 0
  const fake = provider('f5', async () => [model(`m${++calls}`)])
  await withRefresh(async () => {
    await refreshStaleModels([fake])
    const later = Date.now() + 25 * 60 * 60 * 1000
    const now = spyOn(Date, 'now').mockReturnValue(later)
    try {
      await refreshStaleModels([fake])
      expect(calls).toBe(2)
    } finally {
      now.mockRestore()
    }
  })
})

test('un refresco pendiente no resucita la lista tras cerrar sesión', async () => {
  const pending = Promise.withResolvers<ModelInfo[]>()
  const fake = provider('f6', () => pending.promise)
  const refresh = refreshModels(fake)
  await forgetModels('f6')
  pending.resolve([model('z')])
  expect(await refresh).toBe(false)
  expect(fake.models().map((m) => m.id)).toEqual(['a', 'b'])
})

// Un modelo configurado que no viene en la lista conserva su ventana de contexto
test('findModel recurre a la lista fija', async () => {
  const fake = {
    ...provider('f7', async () => [model('z')]),
    fallbackModels: [model('a', 5000)],
  }
  await refreshModels(fake)
  expect(findModel(fake, 'a').contextWindow).toBe(5000)
})

test('claude: los alias fijos no desaparecen aunque el SDK no los liste', async () => {
  const fake = (() => ({
    supportedModels: async () => [
      { value: 'opus', displayName: 'Opus', description: '' },
      { value: 'sonnet[1m]', displayName: 'Sonnet 1M', description: '' },
    ],
    close: () => {},
  })) as never
  const claude = new ClaudeSdkProvider(fake)
  await refreshModels(claude)
  expect(claude.models().map((m) => m.id)).toEqual([
    'sonnet',
    'opus',
    'haiku',
    'sonnet[1m]',
  ])
  await forgetModels('claude')
})

// Renovar rota el refresh token: en segundo plano podría chocar con un turno
test('openai: pedir los modelos nunca renueva el token', async () => {
  await setCredential('openai', {
    type: 'oauth',
    accessToken: 'viejo',
    refreshToken: 'r',
    expiresAt: 0,
  })
  const fetch = spyOn(globalThis, 'fetch')
  try {
    expect(
      await new OpenAIProvider().fetchModels(AbortSignal.timeout(2000)),
    ).toEqual([])
    expect(fetch).not.toHaveBeenCalled()
  } finally {
    fetch.mockRestore()
  }
})

test('copilot: la renovación del token se cancela con el timeout', async () => {
  const hung = Bun.serve({
    port: 0,
    fetch: () => new Promise<Response>(() => {}),
  })
  const previous = process.env.KYUBI_COPILOT_GITHUB_API_URL
  process.env.KYUBI_COPILOT_GITHUB_API_URL = hung.url.origin
  try {
    await setCredential('copilot', {
      type: 'oauth',
      accessToken: 't',
      refreshToken: 'g',
      expiresAt: 0,
    })
    await expect(
      new CopilotProvider().fetchModels(AbortSignal.timeout(50)),
    ).rejects.toThrow()
  } finally {
    if (previous) process.env.KYUBI_COPILOT_GITHUB_API_URL = previous
    else delete process.env.KYUBI_COPILOT_GITHUB_API_URL
    hung.stop(true)
  }
}, 1000)

test('al arrancar se piden las listas aunque la caché sea reciente', async () => {
  let calls = 0
  const fake = provider('f8', async () => [model(`m${++calls}`)])
  await refreshModels(fake)
  await withRefresh(() => refreshAllModels([fake]))
  expect(fake.models()[0]!.id).toBe('m2')
})

test('/model espera al refresco del arranque si aún no hay lista', async () => {
  const pending = Promise.withResolvers<ModelInfo[]>()
  const fake = provider('f9', () => pending.promise)
  await withRefresh(async () => {
    void refreshAllModels([fake])
    const opened = refreshStaleModels([fake])
    setTimeout(() => pending.resolve([model('z')]), 10)
    await opened
    expect(fake.models()[0]!.id).toBe('z')
  })
})

// Al arrancar, copilot puede renovar su token mientras otro provider renueva el suyo
test('guardar credenciales a la vez no pierde ninguna', async () => {
  const names = ['p1', 'p2', 'p3', 'p4', 'p5']
  await Promise.all(
    names.map((name) => setCredential(name, { type: 'api', key: name })),
  )
  for (const name of names)
    expect(await getCredential(name)).toEqual({ type: 'api', key: name })
})

test('un fallo al arrancar no impide que /model vuelva a pedir la lista', async () => {
  let online = false
  const fake = provider('f10', async () => {
    if (!online) throw new Error('sin red')
    return [model('z')]
  })
  await withRefresh(async () => {
    await refreshAllModels([fake])
    online = true
    await refreshStaleModels([fake])
  })
  expect(fake.models()[0]!.id).toBe('z')
})

test('auth.json enlazado (dotfiles) sigue siendo un enlace', async () => {
  const previous = process.env.KYUBI_HOME!
  const home = join(previous, 'enlazado')
  const target = join(home, 'dotfiles.json')
  await mkdir(home, { recursive: true })
  await Bun.write(target, '{}')
  await symlink(target, join(home, 'auth.json'))
  process.env.KYUBI_HOME = home
  try {
    await setCredential('p', { type: 'api', key: 'k' })
    expect(await Bun.file(target).json()).toEqual({
      p: { type: 'api', key: 'k' },
    })
  } finally {
    process.env.KYUBI_HOME = previous
  }
})
