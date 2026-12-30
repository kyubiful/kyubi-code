// Modelos que cada provider dice tener, guardados en ~/.kyubi/models/<provider>.json.
//
// `provider.models()` es síncrono (se usa al arrancar para elegir modelo y saber su
// ventana de contexto), así que la red solo se usa para refrescar esta caché: al
// abrir la TUI (en segundo plano), al hacer login y al abrir /model. Sin caché se
// usa la lista fija de cada provider.
// KYUBI_MODELS_REFRESH=off desactiva el refresco de la TUI y de /model.
import { readFileSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { kyubiHome } from './paths.ts'
import type { ModelInfo, Provider } from './provider.ts'

const MAX_AGE_MS = 24 * 60 * 60 * 1000
const RETRY_MS = 60 * 60 * 1000 // tras un fallo, dentro del mismo proceso
const TIMEOUT_MS = 5000

type CacheFile = { fetchedAt: number; models: ModelInfo[] }

// El id llega de la línea de comandos (`logout <id>`): no puede salir de models/
function cachePath(id: string): string | undefined {
  if (!/^[a-z0-9-]+$/.test(id)) return undefined
  return join(kyubiHome(), 'models', `${id}.json`)
}

// El fichero puede estar corrupto o editado a mano: solo valen entradas completas
function isModel(value: unknown): value is ModelInfo {
  const model = value as Partial<ModelInfo> | null
  return (
    typeof model?.id === 'string' &&
    typeof model.name === 'string' &&
    typeof model.contextWindow === 'number' &&
    typeof model.maxOutputTokens === 'number'
  )
}

function read(id: string): CacheFile | undefined {
  const path = cachePath(id)
  if (!path) return undefined
  try {
    const data = JSON.parse(readFileSync(path, 'utf8')) as CacheFile
    const models = data.models.filter(isModel)
    return models.length ? { ...data, models } : undefined
  } catch {
    return undefined // no existe o está corrupta
  }
}

// Los de la lista fija van primero y en su orden: así el modelo por defecto (el
// primero) no depende de cómo ordene la API
export function cachedModels(id: string, fallback: ModelInfo[]): ModelInfo[] {
  const cached = read(id)?.models
  if (!cached) return fallback
  const rank = (model: ModelInfo) => {
    const index = fallback.findIndex((m) => m.id === model.id)
    return index === -1 ? fallback.length : index
  }
  return [...cached].sort((a, b) => rank(a) - rank(b))
}

const versions = new Map<string, number>() // cambia al olvidar una lista

// Nunca lanza: si falla, se sigue con lo que hubiera
export async function refreshModels(
  provider: Provider,
  timeoutMs = TIMEOUT_MS,
): Promise<boolean> {
  const path = cachePath(provider.id)
  if (!provider.fetchModels || !path) return false
  const version = versions.get(path)
  const signal = AbortSignal.timeout(timeoutMs)
  try {
    // La carrera cubre los pasos que no atienden a la señal (renovar un token)
    const models = await Promise.race([
      provider.fetchModels(signal),
      new Promise<never>((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason)),
      ),
    ])
    // Si mientras tanto se ha cerrado sesión, esta lista ya no vale
    if (!models.length || versions.get(path) !== version) return false
    await mkdir(join(kyubiHome(), 'models'), { recursive: true })
    const data: CacheFile = { fetchedAt: Date.now(), models }
    await Bun.write(path, JSON.stringify(data, null, 2))
    return true
  } catch {
    return false
  }
}

// Último intento de cada lista en este proceso
const attempted = new Map<string, { at: number; done: Promise<boolean> }>()

function start(provider: Provider, key: string): Promise<boolean> {
  const done = refreshModels(provider)
  attempted.set(key, { at: Date.now(), done })
  return done
}

// Al abrir la TUI: pide todas las listas, sea cual sea su antigüedad
export async function refreshAllModels(providers: Provider[]): Promise<void> {
  if (process.env.KYUBI_MODELS_REFRESH === 'off') return
  await Promise.all(
    providers.map((provider) => {
      const key = cachePath(provider.id)
      if (!provider.fetchModels || !key) return false
      // Si falla (sin red, token caducado), /model debe poder volver a pedirla
      return start(provider, key).then((ok) => {
        if (!ok) attempted.delete(key)
        return ok
      })
    }),
  )
}

// Refresca las cachés de más de un día. Solo espera a los providers que aún no
// tienen ninguna; el resto se actualiza en segundo plano
export async function refreshStaleModels(providers: Provider[]): Promise<void> {
  if (process.env.KYUBI_MODELS_REFRESH === 'off') return
  const waiting: Promise<boolean>[] = []
  for (const provider of providers) {
    const cache = read(provider.id)
    if (cache && Date.now() - cache.fetchedAt < MAX_AGE_MS) continue
    const key = cachePath(provider.id)
    if (!provider.fetchModels || !key) continue
    const last = attempted.get(key)
    // Si ya se está pidiendo (o se intentó hace poco) no se repite
    const refresh =
      last && Date.now() - last.at < RETRY_MS ? last.done : start(provider, key)
    if (!cache) waiting.push(refresh)
  }
  await Promise.all(waiting)
}

// Al cerrar sesión o cambiar de cuenta, la lista deja de ser válida
export async function forgetModels(id: string): Promise<void> {
  const path = cachePath(id)
  if (!path) return
  versions.set(path, (versions.get(path) ?? 0) + 1)
  attempted.delete(path)
  await rm(path, { force: true })
}
