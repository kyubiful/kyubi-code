// Deja un texto en una sola línea de como mucho `max` caracteres
export function truncate(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ')
  return line.length > max ? `${line.slice(0, Math.max(0, max - 1))}…` : line
}
