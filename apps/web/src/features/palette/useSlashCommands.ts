// The slash commands the palette lists for a query that starts with `/`. Moved out of Palette.tsx so that component stays
// under its size limit.
import { type CommandHost, fixedBuiltinCommands, type SessionInventoryT } from '@talos-app/protocol'
import { useMemo } from 'react'
import { commandBlock, filterCommands } from '../session/logic.ts'

export function useSlashCommands({
  query,
  ownSession,
  threadInv,
  inventory,
  modOnline,
  mainControls,
  host,
}: {
  query: string
  ownSession: boolean
  threadInv: SessionInventoryT | undefined
  inventory: SessionInventoryT | undefined
  modOnline: boolean
  mainControls: boolean
  /** What runs the session: with no list yet, only the built-ins it runs are offered. */
  host: CommandHost
}) {
  // Commands are listed for a query that starts with `/` only; the blocked rule is the composer picker's own (commandBlock).
  return useMemo(() => {
    const typed = query.trim()
    if (!typed.startsWith('/')) return []
    const list = (ownSession ? threadInv?.commands : inventory?.commands) ?? fixedBuiltinCommands(host)
    // "/model opus": the first word names the command, the rest are its arguments
    const [head = '', ...rest] = typed.split(/\s+/)
    const hasArgs = rest.length > 0
    const found = filterCommands(list, head, 8).filter(
      (c) => !hasArgs || c.name.toLowerCase() === head.slice(1).toLowerCase(),
    )
    return found.map((cmd) => ({
      cmd,
      ...commandBlock(cmd, (modOnline && !ownSession) || (cmd.name === 'compact' && mainControls), list),
    }))
  }, [inventory, threadInv, query, modOnline, ownSession, mainControls, host])
}
