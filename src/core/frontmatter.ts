// Archivos Markdown con cabecera YAML (comandos, skills, agentes):
//
// ---
// description: Revisa el código
// ---
// Cuerpo del archivo...
export type Frontmatter = { data: Record<string, unknown>; body: string }

class FrontmatterError extends Error {}

export function parseFrontmatter(text: string): Frontmatter {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  if (!match) return { data: {}, body: text }
  const data = Bun.YAML.parse(match[1]!)
  return {
    data:
      typeof data === 'object' && data !== null
        ? (data as Record<string, unknown>)
        : {},
    body: match[2]!,
  }
}

// Para archivos que ponen límites (agentes): una cabecera que no se entiende
// no puede ignorarse, porque el límite desaparecería
function parseStrict(text: string): Frontmatter {
  const header = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  if (!header) {
    if (text.trimStart().startsWith('---'))
      throw new Error(
        'la cabecera debe empezar en la línea 1 y cerrarse con ---',
      )
    return { data: {}, body: text }
  }
  const data = Bun.YAML.parse(header[1]!) ?? {}
  if (typeof data !== 'object' || Array.isArray(data))
    throw new Error('la cabecera debe ser una lista de "clave: valor"')
  return { data: data as Record<string, unknown>, body: header[2]! }
}

// Lee todos los .md de una carpeta (o los SKILL.md de sus subcarpetas).
// Con `strict`, un archivo que no se entiende es un error
export async function readMarkdownDir(
  dir: string,
  pattern = '*.md',
  { strict = false } = {},
): Promise<{ path: string; name: string; frontmatter: Frontmatter }[]> {
  const results = []
  try {
    for await (const file of new Bun.Glob(pattern).scan({ cwd: dir })) {
      const path = `${dir}/${file}`
      const name = file.replace(/\/SKILL\.md$/, '').replace(/\.md$/, '')
      const text = await Bun.file(path).text()
      let frontmatter: Frontmatter
      try {
        frontmatter = strict ? parseStrict(text) : parseFrontmatter(text)
      } catch (error) {
        if (!strict) throw error
        throw new FrontmatterError(`${path}: ${(error as Error).message}`)
      }
      results.push({ path, name, frontmatter })
    }
  } catch (error) {
    if (error instanceof FrontmatterError) throw error
    // La carpeta no existe: no hay nada que cargar
  }
  return results.sort((a, b) => a.name.localeCompare(b.name))
}
