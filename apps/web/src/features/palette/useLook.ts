// The palette's hold on the looks: what is set now (for the list) and how a choice is applied (the Settings controls' own setters).
import { STOCK_THEME_IDS, type StockThemeId, THEMES_V2_FEATURE } from '@talos-app/protocol'
import { useMemo } from 'react'
import { TalosClientError, useTalosClient } from '../../lib/client.ts'
import {
  getStockTheme,
  pickStockTheme,
  setCodeFont,
  setCodeSize,
  setStockTheme,
  setTextSize,
  setTheme,
  themeKey,
  useCodeType,
  useStockTheme,
  useTextSize,
  useTheme,
} from '../../lib/theme.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { NOT_CONNECTED_LINE, useWriteBlock } from '../settings/offline.ts'
import type { AppearanceNow, AppearanceSet } from './appearance.ts'

const SAVED_OFFLINE = 'Saved. It applies on your other devices when your Mac is back.'

export function useLook(setNote: (text: string) => void): {
  look: AppearanceNow
  /** Applied on the spot. A colour theme is saved to the config, as in Settings. */
  applyLook: (set: AppearanceSet) => void
} {
  const client = useTalosClient()
  // as in Settings: not connected, a colour theme cannot be saved, so it is not applied (the Mac offline it still is)
  const notConnected = useWriteBlock() === 'link'
  const theme = useTheme()
  const stockTheme = useStockTheme()
  const textSize = useTextSize()
  const code = useCodeType()
  // the two newer stock themes are offered only once the Mac lists themes/2 (or one is already applied), as in Settings
  const feature = useFeature(THEMES_V2_FEATURE)
  const stockIds: StockThemeId[] = useMemo(
    () => STOCK_THEME_IDS.filter((id) => (id !== 'iris' && id !== 'harbor') || feature !== 'off' || stockTheme === id),
    [feature, stockTheme],
  )
  const look = useMemo(
    () => ({ theme, stockTheme, textSize, codeFont: code.font, codeSize: code.size, stockIds }),
    [theme, stockTheme, textSize, code.font, code.size, stockIds],
  )
  const applyLook = (set: AppearanceSet) => {
    setNote('')
    if (set.what === 'theme') return setTheme(set.value)
    if (set.what === 'textSize') return setTextSize(set.value)
    if (set.what === 'codeFont') return setCodeFont(set.value)
    if (set.what === 'codeSize') return setCodeSize(set.value)
    if (notConnected) return setNote(NOT_CONNECTED_LINE)
    const id = set.value
    const before = getStockTheme()
    pickStockTheme(id)
    client.patchConfig({ theme: id === 'talos' ? null : id }).catch((e: unknown) => {
      if (e instanceof TalosClientError && e.code === 'mac_offline') return setNote(SAVED_OFFLINE) // the relay keeps it for the Mac
      if (themeKey(getStockTheme()) === id) setStockTheme(before)
      setNote('Could not save that theme.')
    })
  }
  return { look, applyLook }
}
