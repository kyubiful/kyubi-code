// El menú que aparece al escribir "/". El teclado lo gestiona app.tsx,
// porque el foco sigue en la caja de texto
import { useTerminalDimensions } from '@opentui/solid'
import { For } from 'solid-js'
import type { Command } from '../../commands/types'
import { theme } from '../theme'
import { truncate } from '../truncate'

const HEIGHT = 8

export function CommandMenu(props: { commands: Command[]; cursor: number }) {
  const size = useTerminalDimensions()
  const start = () =>
    Math.max(
      0,
      Math.min(props.cursor - HEIGHT / 2, props.commands.length - HEIGHT),
    )

  return (
    <box
      flexDirection="column"
      flexShrink={0}
      backgroundColor={theme.backgroundPanel}
    >
      <For each={props.commands.slice(start(), start() + HEIGHT)}>
        {(command, index) => {
          const active = () => start() + index() === props.cursor
          const name = `/${command.name}${command.argsHint ? ` ${command.argsHint}` : ''}`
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
                {name}
              </text>
              <text fg={theme.muted}>
                {truncate(command.description, size().width - name.length - 8)}
              </text>
            </box>
          )
        }}
      </For>
    </box>
  )
}
