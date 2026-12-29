import { z } from 'zod'
import { defineTool } from '../core/tools'

export function worktreeTools(
  enter: (name: string) => Promise<string>,
  exit: () => string,
) {
  return [
    defineTool({
      name: 'enter_worktree',
      description: `Crea (o reutiliza) un git worktree y pasa a trabajar en él.
Úsala SOLO si el usuario pide trabajar en un worktree. Por defecto se editan sus archivos directamente.`,
      schema: z.object({
        name: z.string().describe('Nombre corto: letras, números, - y _'),
      }),
      readOnly: false,
      permissionTarget: (input) => input.name,
      execute: async (input) => await enter(input.name),
    }),
    defineTool({
      name: 'exit_worktree',
      description:
        'Vuelve del worktree a la carpeta original. No mergea nada. Úsala solo si el usuario lo pide.',
      schema: z.object({}),
      readOnly: false,
      execute: async () => exit(),
    }),
  ]
}
