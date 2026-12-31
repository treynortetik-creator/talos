// The palette's hold on the looks: what is set now (for the list) and how a choice is applied (the Settings controls' own setters).
import { offeredStockThemes, THEMES_V2_FEATURE, THEMES_V3_FEATURE } from '@talos-app/protocol'
import { useMemo } from 'react'
import { TalosClientError, useTalosClient } from '../../lib/client.ts'
import { macWords } from '../../lib/hostWords.ts'
import {
  currentThemeMode,
  getStockTheme,
  isStockThemeApplied,
  pickStockTheme,
  restoreStockThemeReset,
  setCodeFont,
  setCodeSize,
  setStockTheme,
  setTextSize,
  setTheme,
  useCodeType,
  useStockTheme,
  useTextSize,
  useTheme,
  withStockTheme,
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
  // the same colour themes as in Settings
  const v2 = useFeature(THEMES_V2_FEATURE)
  const v3 = useFeature(THEMES_V3_FEATURE)
  const stockIds = useMemo(
    () => offeredStockThemes((f) => (f === THEMES_V3_FEATURE ? v3 : v2) === 'off', stockTheme),
    [v2, v3, stockTheme],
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
    const before = getStockTheme()
    const next = withStockTheme(before, currentThemeMode(), set.value)
    const wasReset = pickStockTheme(next)
    client.patchConfig({ theme: next === 'talos' ? null : next }).catch((e: unknown) => {
      if (e instanceof TalosClientError && e.code === 'mac_offline') return setNote(macWords(SAVED_OFFLINE)) // the relay keeps it for the Mac
      if (isStockThemeApplied(next)) {
        setStockTheme(before)
        restoreStockThemeReset(wasReset)
      }
      setNote('Could not save that theme.')
    })
  }
  return { look, applyLook }
}
