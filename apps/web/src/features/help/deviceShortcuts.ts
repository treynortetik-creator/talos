import type { Key, Section } from '@talos-app/protocol/help-content'
import { chordLabel, isMacPlatform, type KeyEntry, type Overrides } from '../../lib/keymap.ts'

/** Resolve the guide before searching it, including individual thread numbers if the range changed. */
export function withDeviceShortcuts(section: Section, keymap: KeyEntry[], overrides: Overrides): Section {
  if (section.id !== 'keys' || !Object.keys(overrides).length) return section
  const byId = new Map(keymap.map((e) => [e.id, e]))
  const mac = isMacPlatform()
  const keys = (e: KeyEntry) => chordLabel(e.chord, mac || e.scope === 'mac-app') || 'Unassigned'
  const documented = new Set<string>()
  function rows(row: Key): Key[] {
    if (row.command === 'thread1') {
      const threads = keymap.filter((e) => e.act.kind === 'thread')
      for (const e of threads) documented.add(e.id)
      if (threads.some((e) => Object.hasOwn(overrides, e.id))) {
        return threads.map((e) => ({ keys: keys(e), what: e.label, when: row.when }))
      }
    }
    if (row.command) {
      documented.add(row.command)
      const e = byId.get(row.command)
      if (e) {
        const custom = Object.hasOwn(overrides, e.id)
        if (e.id === 'threadPrev' && (custom || Object.hasOwn(overrides, 'threadNext'))) {
          return [{ ...row, keys: keys(e), when: row.when.replace('these two keys', '⌘[ and ⌘]') }]
        }
        if (custom) return [{ ...row, keys: keys(e) }]
      }
    }
    if (row.mentionsPalette && Object.hasOwn(overrides, 'palette')) {
      return [{ ...row, when: 'On the Terminal screen, while its tabs show.' }]
    }
    return [row]
  }
  return {
    ...section,
    blocks: section.blocks.map((block) => {
      if (block.kind !== 'keys') return block
      const groups = block.groups.map((g) => ({ ...g, rows: g.rows.flatMap(rows) }))
      const extra = keymap.filter((e) => Object.hasOwn(overrides, e.id) && !documented.has(e.id))
      if (extra.length)
        groups.push({
          title: 'Custom shortcuts',
          rows: extra.map((e) => ({ keys: keys(e), what: e.label, when: 'On this device.' })),
        })
      return { ...block, groups }
    }),
  }
}
