// Ported from t3code apps/web/src/components/settings/KeybindingsSettings.tsx, commit a154aa71, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
import { Ellipsis } from 'lucide-react'
import { type KeyboardEvent, useCallback, useRef, useState } from 'react'
import { captureChord, captureRefusal } from '../../lib/captureChord.ts'
import { bindingConflict, saveBinding, useDeviceKeymap } from '../../lib/deviceKeymap.ts'
import {
  type Chord,
  chordLabel,
  DEFAULT_KEYMAP,
  isMacPlatform,
  type KeyEntry,
  type Overrides,
} from '../../lib/keymap.ts'
import { isImeKey } from '../../ui/keys.ts'
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/popover.tsx'
import type { SettingsSectionProps } from '../contracts.ts'
import { SendShortcutRow } from './SendShortcutRow.tsx'

const GROUPS: KeyEntry['group'][] = ['Go to', 'Threads', 'Panels', 'App']
const pill = 'min-h-8 rounded-button border border-line bg-surface-2 px-2 font-mono text-xs hover:border-accent'

function ShortcutRow({ entry, overrides, mac }: { entry: KeyEntry; overrides: Overrides; mac: boolean }) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<{ chord: Chord; event: globalThis.KeyboardEvent }>()
  const [error, setError] = useState('')
  const [menu, setMenu] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const focusCapture = useCallback((field: HTMLInputElement | null) => field?.focus(), [])
  const custom = Object.hasOwn(overrides, entry.id)
  const conflict = draft && bindingConflict(overrides, entry.id, draft.chord, { event: draft.event, mac })
  const label = chordLabel(entry.chord, mac) || 'Unassigned'
  function finish() {
    setEditing(false)
    setDraft(undefined)
    setError('')
    requestAnimationFrame(() => button.current?.focus())
  }
  function cancelOnEscape(event: KeyboardEvent) {
    if (event.key !== 'Escape' || event.altKey || event.shiftKey || event.ctrlKey || event.metaKey) return false
    if (event.repeat || isImeKey(event.nativeEvent)) return false
    event.preventDefault()
    event.stopPropagation()
    finish()
    return true
  }
  function save(chord: Chord | null, event?: globalThis.KeyboardEvent) {
    setMenu(false)
    const problem = saveBinding(entry.id, chord, event ? { event, mac } : undefined)
    if (problem) setError(problem)
    else finish()
  }
  return (
    <li className="flex min-h-12 flex-wrap items-center gap-2 px-3 py-2 text-sm">
      <div className="mr-auto">
        <span>{entry.label}</span>
        {custom && <span className="ml-2 rounded-button border border-line px-1.5 text-xs text-text-2">Custom</span>}
        {entry.scope === 'mac-app' && (
          <span className="block text-xs text-text-2">Mac app only · outside text fields</span>
        )}
      </div>
      {editing ? (
        <>
          {draft && (
            <button
              type="button"
              className="rounded-button bg-accent px-2 py-1 text-on-accent"
              disabled={!!conflict}
              onClick={() => save(draft.chord, draft.event)}
              onKeyDown={cancelOnEscape}
            >
              Save
            </button>
          )}
          <input
            ref={focusCapture}
            aria-label={`Keybinding for ${entry.label}`}
            placeholder="Press shortcut"
            readOnly
            className="w-36 rounded-button border border-line bg-surface px-2 py-1 font-mono text-sm"
            value={draft ? chordLabel(draft.chord, mac) : ''}
            onBlur={() => {
              if (!draft) {
                setEditing(false)
                setError('')
              }
            }}
            onKeyDown={(event) => {
              event.stopPropagation()
              if (event.key === 'Tab') return
              event.preventDefault()
              if (event.repeat || isImeKey(event.nativeEvent)) return
              if (cancelOnEscape(event)) return
              if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey && draft && !conflict)
                return save(draft.chord, draft.event)
              if (/^(Meta|Control|Shift|Alt)$/.test(event.key)) return
              const next = captureChord(event.nativeEvent, mac, entry.scope)
              setDraft(next ? { chord: next, event: event.nativeEvent } : undefined)
              setError(
                next
                  ? ''
                  : (captureRefusal(event.nativeEvent, mac) ?? `Choose an available ${mac ? 'Cmd' : 'Ctrl'} shortcut.`),
              )
            }}
          />
          <button type="button" onClick={finish} onKeyDown={cancelOnEscape} className="text-xs text-text-2">
            Cancel
          </button>
        </>
      ) : (
        <button
          type="button"
          ref={button}
          aria-label={`Edit shortcut for ${entry.label}: ${label}`}
          className={pill}
          onClick={() => {
            setEditing(true)
            setError('')
          }}
        >
          {label}
        </button>
      )}
      {custom || entry.chord ? (
        <Popover open={menu} onOpenChange={setMenu}>
          <PopoverTrigger asChild>
            <button
              type="button"
              className="grid size-8 place-items-center rounded-button text-text-2 hover:bg-surface-2"
              aria-label={`Actions for ${entry.label}`}
            >
              <Ellipsis size={16} />
            </button>
          </PopoverTrigger>
          <PopoverContent align="end" aria-label={`Actions for ${entry.label}`} className="w-auto p-1">
            {custom && (
              <button
                type="button"
                className="block px-3 py-2"
                onClick={() => save(DEFAULT_KEYMAP.find((e) => e.id === entry.id)?.chord ?? null)}
              >
                Reset to default
              </button>
            )}
            {entry.chord && (
              <button type="button" className="block px-3 py-2" onClick={() => save(null)}>
                Unassign
              </button>
            )}
          </PopoverContent>
        </Popover>
      ) : (
        <span className="size-8" aria-hidden="true" />
      )}
      {(conflict || error) && (
        <span role="alert" className="w-full text-xs text-text-2">
          {conflict ? `Already assigned to ${conflict}.` : error}
        </span>
      )}
    </li>
  )
}

export function ShortcutsSection({ mac = isMacPlatform() }: SettingsSectionProps & { mac?: boolean }) {
  const { keymap, overrides } = useDeviceKeymap()
  return (
    <section aria-labelledby="shortcuts-h" data-testid="shortcuts-section">
      <h2 id="shortcuts-h" className="m-0 mb-1 font-display text-xl font-semibold">
        Keyboard shortcuts
      </h2>
      <SendShortcutRow mac={mac} />
      <p className="mt-0 mb-4 text-sm text-text-2">
        {mac ? '⌘S' : 'Ctrl+S'} in the message box saves the message for later.
      </p>
      <p className="mt-0 mb-4 text-sm text-text-2">
        Select a shortcut to change it on this device. Esc cancels recording.
      </p>
      {GROUPS.map((group) => (
        <div key={group} className="mb-5">
          <h3 className="m-0 mb-2 text-sm font-semibold text-text-2">{group}</h3>
          <ul className="m-0 list-none divide-y divide-line rounded-card border border-line bg-surface p-0">
            {keymap
              .filter((e) => e.group === group)
              .map((entry) => (
                <ShortcutRow key={entry.id} entry={entry} overrides={overrides} mac={mac} />
              ))}
          </ul>
        </div>
      ))}
    </section>
  )
}
