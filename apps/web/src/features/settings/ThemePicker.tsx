// Settings > Appearance > Colour theme: the stock themes (five; the original three until the Mac lists themes/2), each
// with a swatch, and a Default theme button. The pick is saved to the owner's config (so every device follows) and
// applied at once. A real refusal puts the old theme back;
// "Mac offline" does not, because the relay keeps the patch and the Mac applies it when it is back.
// Default theme is an ordinary pick of talos: the same code path and the same patch as tapping Talos.
import { STOCK_THEME_IDS, STOCK_THEMES, type StockThemeId, THEMES_V2_FEATURE } from '@talos-app/protocol'
import { useState } from 'react'
import { TalosClientError, useTalosClient } from '../../lib/client.ts'
import type { Failure } from '../../lib/failure.ts'
import {
  getStockTheme,
  pickStockTheme,
  restoreStockThemeReset,
  setStockTheme,
  themeKey,
  useStockTheme,
} from '../../lib/theme.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { FailureNote } from '../../ui/FailureNote.tsx'
import { Button } from '../../ui/index.ts'
import { patchFailure } from '../threads/manage/useThreadPatch.ts'
import { NOT_CONNECTED_LINE, useWriteBlock } from './offline.ts'

const SAVED_OFFLINE = 'Saved. It applies on your other devices when your Mac is back.'
const LABEL: Record<StockThemeId, string> = {
  talos: 'Talos',
  paper: 'Paper',
  hearth: 'Hearth',
  iris: 'Iris',
  harbor: 'Harbor',
}

/** The stock themes added after the first three: they need `themes/2` from the Mac. */
const NEWER_IDS: readonly StockThemeId[] = ['iris', 'harbor']

/** Four chips: the page, the card and the accent in light, and the page in dark. */
function Swatch({ id }: { id: StockThemeId }) {
  const t = STOCK_THEMES.find((x) => x.name === id)
  if (!t) return null
  const chips = [t.light['--bg'], t.light['--surface'], t.light['--accent'], t.dark['--bg']]
  return (
    <span
      data-testid="theme-swatch"
      aria-hidden="true"
      className="flex overflow-hidden rounded-button border border-line"
    >
      {chips.map((c, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: four fixed chips
        <span key={i} className="h-5 w-5" style={{ backgroundColor: c }} />
      ))}
    </span>
  )
}

export function ThemePicker({ readOnly: readOnlyProp }: { readOnly: boolean }) {
  const client = useTalosClient()
  // not connected, a pick cannot be sent; the Mac offline it still can (the relay keeps it), so only the link greys it
  const notConnected = useWriteBlock() === 'link'
  const readOnly = readOnlyProp || notConnected
  const current = useStockTheme()
  // An older Mac drops iris and harbor to talos, so they are offered only once it lists themes/2 (or already holds one).
  const feature = useFeature(THEMES_V2_FEATURE)
  const ids = STOCK_THEME_IDS.filter((id) => !NEWER_IDS.includes(id) || feature !== 'off' || current === id)
  const [note, setNote] = useState<({ kind: 'saved' | 'error' } & Failure) | null>(null)
  const choose = async (id: StockThemeId) => {
    const before = getStockTheme()
    setNote(null)
    const wasReset = pickStockTheme(id)
    try {
      await client.patchConfig({ theme: id === 'talos' ? null : id })
    } catch (e) {
      if (e instanceof TalosClientError && e.code === 'mac_offline') {
        setNote({ kind: 'saved', text: SAVED_OFFLINE })
        return
      }
      // Roll back only our own pick: a theme synced in from another device meanwhile is newer, so it stays.
      if (themeKey(getStockTheme()) === id) {
        setStockTheme(before)
        restoreStockThemeReset(wasReset)
      }
      setNote({ kind: 'error', ...patchFailure(e) })
    }
  }
  return (
    <div className="flex flex-col gap-2">
      <h3 className="m-0 mt-2 text-base font-medium">Colour theme</h3>
      {notConnected && <p className="m-0 text-sm text-text-2">{NOT_CONNECTED_LINE}</p>}
      <div id="colour-theme" role="radiogroup" aria-label="Colour theme" className="flex flex-wrap gap-2">
        {ids.map((id) => (
          <Button
            key={id}
            role="radio"
            aria-checked={current === id}
            variant={current === id ? 'primary' : 'outline'}
            disabled={readOnly}
            onClick={() => void choose(id)}
          >
            <span className="flex items-center gap-2">
              <Swatch id={id} />
              {LABEL[id]}
            </span>
          </Button>
        ))}
      </div>
      <div>
        <Button variant="outline" disabled={readOnly || current === 'talos'} onClick={() => void choose('talos')}>
          Default theme
        </Button>
      </div>
      {current === 'custom' && (
        <p className="m-0 text-sm text-text-2">
          A custom theme your agent drafted is applied. Default theme goes back to Talos.
        </p>
      )}
      <p className="m-0 text-sm text-text-2">On all your devices. Light, dark and text size stay per device.</p>
      {note?.kind === 'error' && <FailureNote said={note} className="m-0 text-sm text-danger" />}
      {note?.kind === 'saved' && (
        <p role="status" className="m-0 text-sm text-text-2">
          {note.text}
        </p>
      )}
    </div>
  )
}
