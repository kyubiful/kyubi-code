// Credenciales guardadas en ~/.kyubi/auth.json (con permisos 600: solo tu usuario)
import { chmod, mkdir, realpath, rename } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Mutex } from './mutex'
import { kyubiHome } from './paths'

export type Credential =
  | {
      type: 'oauth'
      accessToken: string
      refreshToken: string
      expiresAt: number // epoch ms
      accountId?: string
      apiUrl?: string // URL de la API que corresponde a la cuenta (copilot)
    }
  | { type: 'api'; key: string }

type AuthFile = Record<string, Credential>

function authPath(): string {
  return join(kyubiHome(), 'auth.json')
}

async function readAll(): Promise<AuthFile> {
  const file = Bun.file(authPath())
  return (await file.exists()) ? await file.json() : {}
}

async function writeAll(data: AuthFile): Promise<void> {
  await mkdir(dirname(authPath()), { recursive: true })
  // Si es un enlace (dotfiles), se escribe en su destino y no se reemplaza
  const path = await realpath(authPath()).catch(() => authPath())
  // Se escribe aparte y se renombra: quien lea a la vez nunca ve medio fichero
  const temp = `${path}.${process.pid}.tmp`
  await Bun.write(temp, JSON.stringify(data, null, 2), { mode: 0o600 })
  await chmod(temp, 0o600)
  await rename(temp, path)
}

// Cada cambio lee y reescribe el fichero entero: de uno en uno, para que dos
// renovaciones de token simultáneas no se pisen
const writes = new Mutex()

export async function getCredential(
  provider: string,
): Promise<Credential | undefined> {
  return (await readAll())[provider]
}

export async function setCredential(provider: string, credential: Credential) {
  await writes.run(async () =>
    writeAll({ ...(await readAll()), [provider]: credential }),
  )
}

export async function removeCredential(provider: string): Promise<boolean> {
  return writes.run(async () => {
    const data = await readAll()
    if (!(provider in data)) return false
    delete data[provider]
    await writeAll(data)
    return true
  })
}
