// A pick follows the owner's settings across devices. The choice of light, dark or system stays on this device.
import {
  offeredStockThemes,
  STOCK_THEMES,
  type StockThemeId,
  stockThemeLabel,
  THEMES_V2_FEATURE,
  THEMES_V3_FEATURE,
  type ThemeMode,
} from '@talos-app/protocol'
import { useState } from 'react'
import { TalosClientError, useTalosClient } from '../../lib/client.ts'
import type { Failure } from '../../lib/failure.ts'
import { macWords } from '../../lib/hostWords.ts'
import {
  getStockTheme,
  isStockThemeApplied,
  pickStockTheme,
  restoreStockThemeReset,
  setStockTheme,
  useStockTheme,
  useTheme,
  withStockTheme,
} from '../../lib/theme.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { FailureNote } from '../../ui/FailureNote.tsx'
import { IconChevron } from '../../ui/icons.tsx'
import { Button } from '../../ui/index.ts'
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/popover.tsx'
import { patchFailure } from '../threads/manage/useThreadPatch.ts'
import { menuNavigation } from '../threads/menu-navigation.ts'
import { NOT_CONNECTED_LINE, useWriteBlock } from './offline.ts'

const SAVED_OFFLINE = 'Saved. It applies on your other devices when your Mac is back.'

function Swatch({ id, mode }: { id: StockThemeId; mode: ThemeMode }) {
  const t = STOCK_THEMES.find((x) => x.name === id)?.[mode]
  if (!t) return null
  const chips = [t['--bg'], t['--surface'], t['--accent'], t['--text']]
  return (
    <span
      data-testid="theme-swatch"
      aria-hidden="true"
      className="flex overflow-hidden rounded-button border border-line"
    >
      {chips.map((c, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: four fixed chips
        <span key={i} className="h-5 w-3 sm:w-5" style={{ backgroundColor: c }} />
      ))}
    </span>
  )
}

function ThemeRow({
  mode,
  disabled,
  choose,
}: {
  mode: ThemeMode
  disabled: boolean
  choose: (mode: ThemeMode, id: StockThemeId) => void
}) {
  const [open, setOpen] = useState(false)
  const label = mode === 'light' ? 'Light theme' : 'Dark theme'
  const current = useStockTheme(mode)
  const v2 = useFeature(THEMES_V2_FEATURE)
  const v3 = useFeature(THEMES_V3_FEATURE)
  const ids = offeredStockThemes((f) => (f === THEMES_V3_FEATURE ? v3 : v2) === 'off', current)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" aria-haspopup="menu" className="flex-wrap justify-between px-3" disabled={disabled}>
          {label}
          <span className="flex flex-wrap items-center gap-2">
            {current === 'custom' ? (
              'Custom'
            ) : (
              <>
                <Swatch mode={mode} id={current} />
                {stockThemeLabel(current)}
              </>
            )}
            <IconChevron className="size-4 rotate-90" />
          </span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-label={label}
        className="max-h-[var(--radix-popover-content-available-height)] w-auto overflow-y-auto p-1"
      >
        <div
          role="menu"
          aria-label="Color theme"
          onKeyDown={(e) => menuNavigation(e, () => setOpen(false))}
          className="flex flex-col gap-1"
        >
          {ids.map((id) => (
            <Button
              key={id}
              role="menuitemradio"
              aria-checked={current === id}
              variant={current === id ? 'primary' : 'ghost'}
              className="flex-wrap justify-start"
              disabled={disabled}
              onClick={() => {
                setOpen(false)
                choose(mode, id)
              }}
            >
              <Swatch mode={mode} id={id} />
              {stockThemeLabel(id)}
              {id === 'talos' && <span className="font-normal">(default)</span>}
            </Button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  )
}

export function ThemePicker() {
  const client = useTalosClient()
  // not connected, a pick cannot be sent; the Mac offline it still can (the relay keeps it), so only the link greys it
  const notConnected = useWriteBlock() === 'link'
  const choice = useTheme()
  const [note, setNote] = useState<({ kind: 'saved' | 'error' } & Failure) | null>(null)
  const choose = async (mode: ThemeMode, value: StockThemeId) => {
    const before = getStockTheme()
    const next = withStockTheme(before, mode, value)
    setNote(null)
    const wasReset = pickStockTheme(next)
    try {
      await client.patchConfig({ theme: next === 'talos' ? null : next })
    } catch (e) {
      if (e instanceof TalosClientError && e.code === 'mac_offline') {
        setNote({ kind: 'saved', text: macWords(SAVED_OFFLINE) })
        return
      }
      // Roll back only our own pick: a theme synced in from another device meanwhile is newer, so it stays.
      if (isStockThemeApplied(next)) {
        setStockTheme(before)
        restoreStockThemeReset(wasReset)
      }
      setNote({ kind: 'error', ...patchFailure(e) })
    }
  }
  return (
    <div id="colour-theme" className="flex max-w-md flex-col gap-2">
      {notConnected && <p className="m-0 text-sm text-text-2">{NOT_CONNECTED_LINE}</p>}
      {choice !== 'dark' && <ThemeRow mode="light" disabled={notConnected} choose={choose} />}
      {choice !== 'light' && <ThemeRow mode="dark" disabled={notConnected} choose={choose} />}
      <p className="m-0 text-sm text-text-2">
        Themes apply to all your devices. Light, dark and text size stay on this device.
      </p>
      {note?.kind === 'error' && <FailureNote said={note} className="m-0 text-sm text-danger" />}
      {note?.kind === 'saved' && (
        <p role="status" className="m-0 text-sm text-text-2">
          {note.text}
        </p>
      )}
    </div>
  )
}
