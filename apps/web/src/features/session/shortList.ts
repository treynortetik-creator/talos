// What the composer's `/` list shows people: five built-ins under plain names, and their own skills and custom commands.
// What is typed is matched against the session's full list, so a command left out here is found by its name.
import type { InventoryCommandT } from '@talos-app/protocol'
import { filterCommands } from './logic.ts'

const BUILTIN_NAMES: ReadonlyMap<string, string> = new Map([
  ['usage', 'How much of your plan is used'],
  ['model', 'Which model your agent uses'],
  ['effort', 'How hard your agent thinks'],
  ['compact', 'Compact this conversation'],
  ['clear', 'Start a new conversation'],
])

/** The small line under two of them: what happens to what your agent knows. */
export const BUILTIN_LINES: Readonly<Record<string, string>> = {
  compact: 'Your agent keeps a summary and gets room again.',
  clear: 'Your agent forgets this chat. The messages stay.',
}

const words = (raw: string) => raw.replace(/[-_]+/g, ' ').trim() || raw
const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

export type ShortRow = { cmd: InventoryCommandT; title: string }

export function shortList(all: readonly InventoryCommandT[]): ShortRow[] {
  const builtins = [...BUILTIN_NAMES].flatMap(([name, title]) =>
    all.filter((c) => c.source === 'builtin' && c.name === name).map((cmd) => ({ cmd, title })),
  )
  const own = all.filter((c) => c.source !== 'builtin')
  const short = (name: string) => sentence(words(name.slice(name.indexOf(':') + 1)))
  const reads = own.map((c) => short(c.name))
  return [
    ...builtins,
    ...own.map((cmd) => {
      const colon = cmd.name.indexOf(':')
      const title = short(cmd.name)
      const twice = colon > 0 && reads.filter((r) => r === title).length > 1
      return {
        cmd,
        title: twice ? `${sentence(words(cmd.name.slice(0, colon)))}: ${words(cmd.name.slice(colon + 1))}` : title,
      }
    }),
  ]
}

/**
 * The rows for typed text: every command of the whole session list that matches by name (`named`), also one the short list
 * leaves out. Then the listed ones whose plain name holds it.
 */
export function searchShort(rows: readonly ShortRow[], all: readonly InventoryCommandT[], query: string) {
  const named = filterCommands(all, `/${query}`)
  const q = query.toLowerCase()
  const byTitle = rows.filter((r) => !named.includes(r.cmd) && r.title.toLowerCase().includes(q)).map((r) => r.cmd)
  return { named, found: [...named, ...byTitle] }
}
