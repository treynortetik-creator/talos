// The commands whose names are close to what was typed (one slip, a missing accent), by the palette's own matching.
// Fetched when the `/` list first opens, so the matcher stays out of the app's first load.
import type { InventoryCommandT } from '@talos-app/protocol'
import { foldSearchQuery, rankSearchGroups, scoreSearchTerms } from '../../lib/paletteSearch.ts'

/** Best match first. `typed` is the text after the "/". */
export function closeCommands(cmds: readonly InventoryCommandT[], typed: string): InventoryCommandT[] {
  const q = foldSearchQuery(typed)
  return rankSearchGroups([{ group: '', items: cmds }], (c, o) => scoreSearchTerms(q, [c.name], o)).flatMap((g) =>
    g.ranked.map((r) => r.item),
  )
}
