// The composer `/` picker (docs/CLAUDE-CODE.md C4.3). Typing "/" at the start of the box lists the inventory's
// commands, skills and plugin commands; choosing one goes through planPaletteRun (via the controller): a skill becomes
// the ordinary text message "/name", a built-in control becomes a signed session.control.
import { fixedBuiltinCommands, type InventoryCommandT } from '@talos-app/protocol'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useStore } from 'zustand'
import { cn } from '../../ui/cn.ts'
import { commandBlock, filterCommands, GROUPS, sdkMainControls } from './logic.ts'
import { type Outcome, useSessionController } from './store.ts'

export type PickerItem = {
  cmd: InventoryCommandT
  disabled: boolean
  reason: string
  badge: string
  warning: string
  id: string
}
/** A picked skill whose words are in the box but have not gone out: which row it was, as the words alone may name several. */
type HeldPick = { threadId: string; words: string; item: PickerItem }
export type PickResult = { clearText: boolean; fillText?: string; note?: Outcome }

const rowKey = (it: PickerItem) => `${it.cmd.source}:${it.cmd.name}`
const SLASH = /^\/([^\s]*)$/

export function useSlashPicker(text: string, threadId: string) {
  const ctl = useSessionController()
  const inventory = useStore(ctl.store, (s) => s.inventory)
  // the mod is Main's: a thread with its own session types its commands (the badge says so)
  const modOnline = useStore(ctl.store, (s) => s.modOnline) && !ctl.ownSession(threadId)
  // with no inventory yet the fixed list of Claude Code's built-ins stands in for it: on an SDK session, only the ones it runs
  const own = ctl.ownSession(threadId)
  // an SDK thread's own session sends its own list (skills and custom commands in it); the rest of the own sessions keep the fixed one
  const threadInv = useStore(ctl.store, () => ctl.threadInventory(threadId))
  const mainControls = useStore(ctl.store, (s) => sdkMainControls(s.state)) && !own
  const host = useStore(ctl.store, () => ctl.sdkHost(threadId)) ? 'sdk' : 'terminal'
  const commands = useMemo(
    () => (own ? threadInv?.commands : inventory?.commands) ?? fixedBuiltinCommands(host),
    [inventory, own, threadInv, host],
  )
  const [dismissedFor, setDismissedFor] = useState<string | null>(null)
  // the highlighted row is kept by identity, so an inventory update that reorders or drops rows keeps it when it survives
  const [activeKey, setActiveKey] = useState<string | null>(null)
  // Leaving the dismissed text ends the dismissal: a later, freshly typed query may open the list again.
  useEffect(() => {
    if (dismissedFor !== null && dismissedFor !== text) setDismissedFor(null)
  }, [dismissedFor, text])
  // Kept while the box is empty (a send in flight, which may give the words back); any other words end it.
  const [heldPick, setHeldPick] = useState<HeldPick | null>(null)
  useEffect(() => {
    if (heldPick !== null && text !== '' && text !== heldPick.words) setHeldPick(null)
  }, [heldPick, text])
  const held = heldPick?.threadId === threadId && heldPick.words === text ? heldPick.item : null
  const m = SLASH.exec(text)
  const open = m !== null && dismissedFor !== text && held === null
  const query = m?.[1] ?? ''

  const items: PickerItem[] = useMemo(() => {
    if (!open) return []
    const found = filterCommands(commands, `/${query}`)
    // An empty query lists everything by group, so the arrow keys walk the screen top to bottom. A typed query keeps the
    // match order (names that start with it first), whatever the group.
    const order = new Map(GROUPS.map((g, i) => [g.source, i]))
    const listed =
      query === '' ? [...found].sort((a, b) => (order.get(a.source) ?? 9) - (order.get(b.source) ?? 9)) : found
    return listed.map((cmd, i) => ({
      cmd,
      id: `slash-opt-${i}`,
      ...commandBlock(cmd, modOnline || (cmd.name === 'compact' && mainControls), commands),
    }))
  }, [open, commands, query, modOnline, mainControls])

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new query starts at the top
  useEffect(() => setActiveKey(null), [query])
  // a highlight whose row is gone falls back to the top row
  const active = Math.max(
    0,
    items.findIndex((it) => rowKey(it) === activeKey),
  )
  const setActive = useCallback((i: number) => setActiveKey(items[i] ? rowKey(items[i]) : null), [items])

  const pick = useCallback(
    async (item: PickerItem): Promise<PickResult> => {
      if (item.disabled) return { clearText: false, note: { kind: 'error', text: `${item.reason}.`, local: true } }
      const { cmd } = item
      const o = await ctl.runPalette(threadId, { source: cmd.source, name: cmd.name, args: '' })
      // A command that needs an argument (/model, /effort, /fast): keep typing instead of failing.
      if (o.kind === 'error' && o.local && o.code === 'args_invalid')
        return { clearText: false, fillText: `/${cmd.name} `, note: o }
      if (o.kind === 'error') return { clearText: false, note: o }
      return { clearText: true, note: o }
    },
    [ctl, threadId],
  )

  /** Handles a key while the list is open; true = consumed. Tab completes the highlighted row into the box (`complete`); Enter runs it. */
  const onKey = useCallback(
    (key: string, choose: (item: PickerItem) => void, complete?: (item: PickerItem) => void): boolean => {
      if (!open) return false
      if (key === 'Escape') {
        setDismissedFor(text)
        return true
      }
      if (items.length === 0) return false
      if (key === 'ArrowDown') {
        setActive((active + 1) % items.length)
        return true
      }
      if (key === 'ArrowUp') {
        setActive((active - 1 + items.length) % items.length)
        return true
      }
      if (key === 'Enter') {
        const it = items[active]
        if (it) choose(it)
        return true
      }
      if (key === 'Tab' && complete) {
        const it = items[active]
        if (it) complete(it)
        return true
      }
      return false
    },
    [open, items, active, text, setActive],
  )

  /** `item` was picked and `words` stand for it in the box: the list stays closed on them, and sending them runs that row. */
  const hold = (item: PickerItem, words: string) => setHeldPick({ threadId, words, item })
  /** The pick went out: the same words written again are a new choice. */
  const release = (item: PickerItem) => setHeldPick((h) => (h?.item === item ? null : h))

  return { open, items, active, setActive, pick, onKey, held, hold, release, query }
}

export type SlashPickerState = ReturnType<typeof useSlashPicker>

export function SlashPicker({ picker, onChoose }: { picker: SlashPickerState; onChoose: (item: PickerItem) => void }) {
  const { open, items, active } = picker
  useEffect(() => {
    document.getElementById(items[active]?.id ?? '')?.scrollIntoView?.({ block: 'nearest' })
  }, [items, active])
  if (!open) return null
  const shell =
    'incised absolute inset-x-2 bottom-full z-10 mb-1 max-h-[45dvh] overflow-y-auto rounded-card border border-line bg-surface p-1'
  if (items.length === 0)
    return (
      <div role="status" className={cn(shell, 'px-3 py-3 text-sm text-text-2')}>
        No matching commands.
      </div>
    )
  let lastGroup = ''
  const grouped = picker.query === ''
  return (
    <div className={shell} data-testid="slash-picker">
      <div role="listbox" id="slash-list" aria-label="Commands">
        {items.map((it, i) => {
          const g = GROUPS.find((x) => x.source === it.cmd.source)?.label ?? ''
          const header = grouped && g !== lastGroup
          lastGroup = g
          return (
            <div key={`${it.cmd.source}:${it.cmd.name}`}>
              {header && (
                <div
                  aria-hidden="true"
                  className="px-3 pt-2 pb-1 text-xs font-semibold uppercase tracking-[var(--tracking-caps)] text-text-2"
                >
                  {g}
                </div>
              )}
              {/* biome-ignore lint/a11y/useKeyWithClickEvents: the textarea owns the keys (combobox pattern) */}
              <div
                role="option"
                id={it.id}
                tabIndex={-1}
                aria-selected={i === active}
                aria-disabled={it.disabled || undefined}
                data-testid="slash-option"
                data-name={it.cmd.name}
                onPointerDown={(e) => e.preventDefault()}
                onMouseEnter={() => picker.setActive(i)}
                onClick={() => onChoose(it)}
                className={cn(
                  'flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-button px-3 py-1.5',
                  i === active && 'bg-surface-2',
                  it.disabled && 'cursor-default italic',
                )}
              >
                <span className="min-w-0">
                  <span className="block truncate font-mono text-sm">/{it.cmd.name}</span>
                  <span className="block truncate text-xs text-text-2">{it.warning || it.cmd.description}</span>
                </span>
                <span data-testid="slash-badge" className="shrink-0 text-xs text-text-2">
                  {it.disabled ? '' : it.badge}
                </span>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
