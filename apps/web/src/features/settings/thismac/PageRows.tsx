// General and Agent: drawn by the page from the shared list, with the values the Mac app sent. Before its first answer every
// row shows without a value; after it, a row the app did not send is not shown.

import {
  MAC_CHARACTER_SIZES,
  MAC_QUIT_SHORTCUTS,
  MAC_SETTINGS_ROWS,
  type MacSettingsRow,
  type MacSettingsTabId,
  SHELL_FEATURE_AWAKE_LOGIN,
} from '@talos-app/protocol'
import { useEffect, useState } from 'react'
import { useTalos } from '../../../lib/client.ts'
import { shellFeatures } from '../../../lib/native/shell.ts'
import { IconChevron } from '../../../ui/icons.tsx'
import { Button, Switch } from '../../../ui/index.ts'
import { Popover, PopoverContent, PopoverTrigger } from '../../../ui/popover.tsx'
import { ThreadOption } from '../../../ui/ThreadOption.tsx'
import { onShellReady } from '../../native/shellReady.ts'
import { menuNavigation } from '../../threads/menu-navigation.ts'
import { macAnchor } from '../settingsIndex.ts'
import { pressMark } from './pressMark.ts'
import {
  forgetMacErrors,
  type MacState,
  macSettings,
  requestMacSettings,
  setMacSetting,
  shownValue,
  useMacSettings,
} from './store.ts'
import { LEFT_OUT_WORDS, MAC_NOTE_WORDS, MAC_REASON_WORDS, macLockWords, QUIT_LABEL, QUIT_WORDS } from './words.ts'

type PageRow = Extract<MacSettingsRow, { draw: 'page' }>
const SIZE_LABEL: Record<(typeof MAC_CHARACTER_SIZES)[number], string> = { standard: 'Standard', mini: 'Small' }

function ThreadPick({ row, value, disabled }: { row: PageRow; value: unknown; disabled: boolean }) {
  const all = useTalos((s) => s.threads)
  // before the first `ready` the list may be missing or old, so a thread it lacks is not known to be gone
  const listed = useTalos((s) => (s.readySeq ?? 0) > 0)
  const threads = all.filter((t) => !t.archived && t.kind !== 'system')
  const picked = typeof value === 'string' ? value : ''
  const other = picked !== '' && !threads.some((t) => t.id === picked)
  const found = all.find((t) => t.id === picked)
  const otherName = found
    ? `${found.name}${found.archived ? ' (archived)' : ''}`
    : listed
      ? 'A thread that is gone'
      : 'Loading'
  return (
    <select
      {...pressMark(row)}
      aria-label={row.title}
      disabled={disabled}
      value={value === undefined ? '' : picked}
      onChange={(e) => setMacSetting(row.id, e.target.value || null)}
      className="h-11 max-w-56 min-w-0 rounded-button border border-line bg-surface px-2 text-sm text-text disabled:opacity-50"
    >
      <option value="">{value === undefined ? '' : 'Default thread'}</option>
      {threads.map((t) => (
        <ThreadOption key={t.id} value={t.id}>
          {t.name}
        </ThreadOption>
      ))}
      {other && <ThreadOption value={picked}>{otherName}</ThreadOption>}
    </select>
  )
}

/** A choice of a few words side by side. */
function Choice<T extends string>({
  row,
  value,
  disabled,
  options,
  label,
}: {
  row: PageRow
  value: unknown
  disabled: boolean
  options: readonly T[]
  label: Record<T, string>
}) {
  return (
    <div
      role="radiogroup"
      aria-label={row.title}
      className="flex flex-wrap justify-end gap-2"
      onKeyDown={(e) => {
        // Only move focus. A change still requires a direct press on the choice.
        const step =
          e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : 0
        if (!step) return
        const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')]
        const i = buttons.indexOf(e.target as HTMLButtonElement)
        if (i < 0) return
        e.preventDefault()
        buttons[(i + step + buttons.length) % buttons.length]?.focus()
      }}
    >
      {options.map((o) => (
        <Button
          key={o}
          {...pressMark(row)}
          role="radio"
          aria-checked={value === o}
          variant={value === o ? 'primary' : 'outline'}
          disabled={disabled}
          onClick={() => setMacSetting(row.id, o)}
        >
          {label[o]}
        </Button>
      ))}
    </div>
  )
}

const awakeChoices = [
  {
    value: true,
    label: 'Always while plugged in',
    detail: 'Your Mac can get messages with the screen off. Closing the lid can still put it to sleep.',
  },
  {
    value: 'working',
    label: 'Only while your agent works',
    detail:
      'Your Mac stays awake while your agent or one of its scripts works, and for 1 more hour. On battery only above 20%. Closing the lid can still put it to sleep. While it sleeps, messages from your phone wait.',
  },
  { value: false, label: 'Never', detail: 'When your Mac sleeps, messages wait and scheduled work may be skipped.' },
] as const

/** Always marked: turning it on also opens Talos at login, which the Mac does only after a press it saw. A select's options can't show one. */
function AwakePick({ row, value, disabled }: { row: PageRow; value: unknown; disabled: boolean }) {
  const [open, setOpen] = useState(false)
  const label = awakeChoices.find((o) => o.value === value)?.label
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          aria-haspopup="menu"
          aria-label={label ? `${row.title}: ${label}` : row.title}
          disabled={disabled}
        >
          {label}
          <IconChevron className="size-4 rotate-90" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        role="menu"
        aria-label={row.title}
        data-left-out={LEFT_OUT_WORDS}
        onKeyDown={(e) => menuNavigation(e, () => setOpen(false))}
        className="flex w-auto flex-col p-1"
      >
        {awakeChoices.map((o) => (
          <Button
            key={o.label}
            {...pressMark({ id: row.id, press: true })}
            role="menuitemradio"
            aria-checked={value === o.value}
            variant={value === o.value ? 'primary' : 'ghost'}
            className="justify-start"
            disabled={disabled}
            onClick={() => {
              if (value !== o.value) setMacSetting(row.id, o.value)
              setOpen(false)
            }}
          >
            {o.label}
          </Button>
        ))}
      </PopoverContent>
    </Popover>
  )
}

function Control({ row, value, disabled }: { row: PageRow; value: unknown; disabled: boolean }) {
  if (row.id === 'keep_awake_on_ac') return <AwakePick row={row} value={value} disabled={disabled} />
  if (row.id === 'notify_thread') return <ThreadPick row={row} value={value} disabled={disabled} />
  if (row.id === 'character_size')
    return <Choice row={row} value={value} disabled={disabled} options={MAC_CHARACTER_SIZES} label={SIZE_LABEL} />
  if (row.id === 'quit_shortcut')
    return <Choice row={row} value={value} disabled={disabled} options={MAC_QUIT_SHORTCUTS} label={QUIT_LABEL} />
  return (
    <Switch
      {...pressMark(row)}
      aria-label={row.title}
      checked={value === true}
      disabled={disabled}
      // Radix calls this inside the click: the message leaves while the owner's click is still the Mac app's to see.
      onCheckedChange={(on) => setMacSetting(row.id, on)}
    />
  )
}

function Row({ row, state }: { row: PageRow; state: MacState }) {
  const known = state.rows?.get(row.id)
  const value = shownValue(state, row.id)
  const locked = known?.locked ?? null
  const error = state.errors[row.id]
  const note = known?.note ?? null
  const awake = row.id === 'keep_awake_on_ac'
  const line =
    row.id === 'quit_shortcut'
      ? QUIT_WORDS[value as keyof typeof QUIT_WORDS]
      : awake
        ? awakeChoices.find((o) => o.value === value)?.detail
        : row.explanation
  return (
    <div id={macAnchor(row.id)} data-mac-row={row.id} className="border-b border-line py-3">
      {/* a control that leaves the words too little room stands under them */}
      <div className="flex min-h-11 flex-wrap items-center justify-end gap-3">
        <div className="min-w-0 flex-1 basis-40">
          <div className="text-base">{row.title}</div>
          {!awake && line && <p className="m-0 text-xs text-text-2">{line}</p>}
        </div>
        <Control row={row} value={value} disabled={!known || locked !== null} />
      </div>
      {awake && line && (
        <p className="m-0 mt-1 text-xs text-text-2">
          {line}
          {shellFeatures().includes(SHELL_FEATURE_AWAKE_LOGIN) &&
            ' Turning this on also sets Talos to open when you log in.'}
        </p>
      )}
      {error ? (
        <p role="alert" className="m-0 text-sm text-danger">
          {MAC_REASON_WORDS[error]}
        </p>
      ) : null}
      {locked ? <p className="m-0 text-sm text-text-2">{macLockWords(row.id, locked)}</p> : null}
      {note ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="m-0 text-sm text-text-2">{MAC_NOTE_WORDS[note]}</p>
          {note === 'character_snoozed' && (
            <Button variant="outline" disabled={locked !== null} onClick={() => setMacSetting('character_show', true)}>
              Bring it back
            </Button>
          )}
        </div>
      ) : null}
    </div>
  )
}

export function PageRows({ tab }: { tab: MacSettingsTabId }) {
  const state = useMacSettings()
  // biome-ignore lint/correctness/useExhaustiveDependencies: a refusal belongs to the visit it was said in, not to the next one
  useEffect(() => {
    forgetMacErrors()
    requestMacSettings()
    // the app may not have been listening yet: ask again after the page's next `ready`, until there is a list
    return onShellReady(() => {
      if (!macSettings().rows) requestMacSettings()
    })
  }, [tab])
  const rows = MAC_SETTINGS_ROWS.filter(
    (r): r is PageRow => r.draw === 'page' && r.tab === tab && (state.rows === null || state.rows.has(r.id)),
  )
  return (
    // a Mac row's value never goes into a bug report's picture
    <div
      data-left-out={LEFT_OUT_WORDS}
      // a held Enter or Space would click again on every repeat: one press is one change
      onKeyDownCapture={(ev) => {
        if (ev.repeat && (ev.key === 'Enter' || ev.key === ' ')) ev.preventDefault()
      }}
    >
      {state.silent && (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <p role="status" className="m-0 text-sm text-text-2">
            Your Mac didn't answer.
          </p>
          <Button variant="outline" onClick={requestMacSettings}>
            Try again
          </Button>
        </div>
      )}
      {rows.map((r, i) => (
        <div key={r.id}>
          {r.group && r.group !== rows[i - 1]?.group && (
            <h3 className="m-0 mt-5 mb-1 text-base font-medium">{r.group}</h3>
          )}
          <Row row={r} state={state} />
        </div>
      ))}
    </div>
  )
}
