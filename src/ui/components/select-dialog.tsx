// Modal centrado con buscador (lo usan /model, /skills, /resume, /rewind...).
// ↑/↓ para moverse, Enter para elegir y Esc para cancelar
import { useKeyboard, useTerminalDimensions } from '@opentui/solid'
import { createMemo, createSignal, For, Show } from 'solid-js'
import type { SelectOption, SelectRequest } from '../../core/events'
import { theme } from '../theme'
import { truncate } from '../truncate'

type Match = { option: SelectOption; index: number }
type Row = { header: string } | { match: Match; position: number }

export function SelectDialog(props: {
  request: SelectRequest
  onDone: () => void
}) {
  const size = useTerminalDimensions()
  const [query, setQuery] = createSignal('')
  // Empieza en la opción actual (p.ej. el modelo en uso)
  const [cursor, setCursor] = createSignal(
    Math.max(
      0,
      props.request.options.findIndex((option) => option.current),
    ),
  )

  const matches = createMemo(() => {
    const words = query().toLowerCase().split(/\s+/).filter(Boolean)
    return props.request.options
      .map((option, index) => ({ option, index }))
      .filter(({ option }) => {
        const text = `${option.group ?? ''} ${option.label} ${option.description ?? ''}`
        return words.every((word) => text.toLowerCase().includes(word))
      })
  })

  const rows = createMemo(() =>
    matches().flatMap((match, position): Row[] => {
      const { group } = match.option
      const item: Row = { match, position }
      return group && group !== matches()[position - 1]?.option.group
        ? [{ header: group }, item]
        : [item]
    }),
  )

  const width = () => Math.min(76, size().width - 4)
  const height = () => Math.max(3, Math.min(14, size().height - 10))

  // Solo se pintan las filas que caben, con el cursor a la vista
  const visible = () => {
    const at = rows().findIndex(
      (row) => 'match' in row && row.position === cursor(),
    )
    const start = Math.max(
      0,
      Math.min(at - Math.floor(height() / 2), rows().length - height()),
    )
    return rows().slice(start, start + height())
  }

  const respond = (index: number | null) => {
    props.request.respond(index)
    props.onDone()
  }

  useKeyboard((key) => {
    const count = matches().length
    if (key.name === 'escape') respond(null)
    else if (key.name === 'return') {
      const match = matches()[cursor()]
      if (match) respond(match.index)
    } else if (key.name === 'up') {
      if (count) setCursor((c) => (c - 1 + count) % count)
    } else if (key.name === 'down') {
      if (count) setCursor((c) => (c + 1) % count)
    } else return // el resto de teclas van al buscador
    key.preventDefault()
  })

  return (
    <box
      position="absolute"
      top={0}
      left={0}
      width="100%"
      height="100%"
      justifyContent="center"
      alignItems="center"
      zIndex={10}
    >
      <box
        flexDirection="column"
        width={width()}
        backgroundColor={theme.backgroundPanel}
        borderStyle="rounded"
        borderColor={theme.accent}
        paddingX={1}
      >
        <box flexDirection="row" justifyContent="space-between">
          <text fg={theme.accent}>{props.request.title}</text>
          <text fg={theme.muted}>esc</text>
        </box>
        <box marginY={1}>
          <input
            focused
            placeholder="Buscar…"
            onInput={(value: string) => {
              setQuery(value)
              setCursor(0)
            }}
          />
        </box>
        <For each={visible()}>
          {(row) => {
            if ('header' in row)
              return <text fg={theme.warning}>{row.header}</text>
            const { option } = row.match
            const active = () => row.position === cursor()
            const label = truncate(option.label, width() - 6)
            const room = width() - 8 - label.length
            return (
              <box
                flexDirection="row"
                gap={2}
                backgroundColor={
                  active() ? theme.backgroundHighlight : theme.backgroundPanel
                }
              >
                <text fg={active() ? theme.selected : theme.text}>
                  {active() ? '❯ ' : '  '}
                  {label}
                </text>
                <Show when={option.description && room > 8}>
                  <text fg={theme.muted}>
                    {truncate(option.description!, room)}
                  </text>
                </Show>
              </box>
            )
          }}
        </For>
        <Show when={!matches().length}>
          <text fg={theme.muted}>Sin resultados</text>
        </Show>
      </box>
    </box>
  )
}
