// Which settings this device has right now. The Settings pages, the search and the palette all ask here, so none offers a page or a
// setting that is not there.
import {
  ALWAYS_ALLOW_FEATURE,
  MAC_SETTING_KEYS,
  MEMORY_ROOTS_FEATURE,
  PAGE_LINKS_FEATURE,
  SETTINGS_LOCK_FEATURE,
  SHARE_FEATURE,
  VOICE_LOCAL_FEATURE,
} from '@talos-app/protocol'
import { useMemo } from 'react'
import { useTalos } from '../../lib/client.ts'
import { detectShell } from '../../lib/native/detect.ts'
import { isNativeShell } from '../../lib/native.ts'
import { onOwnServer } from '../../lib/ownServer.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { handsfreeHere } from '../handsfree/phone.ts'
import { useWorkersStatus } from '../thread-sessions/store.ts'
import type { SectionId } from './groups.ts'
import { macAnchor, type Need, SETTINGS_INDEX, type SettingEntry } from './settingsIndex.ts'
import { macSettingsHere } from './thismac/available.ts'
import { useMacSettings } from './thismac/store.ts'
import { PHONE_QUERY, useMediaQuery } from './useMedia.ts'

export function useSettingsHere(): {
  available: (id: SectionId) => boolean
  settings: readonly SettingEntry[]
  /** This window's Mac app answers for its own settings: the This Mac group. */
  thisMac: boolean
} {
  const wide = useMediaQuery('(min-width: 768px)')
  const phone = useMediaQuery(PHONE_QUERY)
  const workers = useWorkersStatus()
  const dedicated = useTalos((s) => s.config?.dedicated?.enabled)
  const work = useTalos((s) => Boolean(s.config?.work))
  const links = useTalos((s) => s.relayFeatures?.includes(PAGE_LINKS_FEATURE))
  const share = useFeature(SHARE_FEATURE) !== 'off' || links
  const folders = useFeature(MEMORY_ROOTS_FEATURE) !== 'off'
  const voice = useFeature(VOICE_LOCAL_FEATURE) !== 'off'
  const mac = useTalos((s) => s.presence.features)
  const macRows = useMacSettings().rows
  const limits = Boolean(workers?.supported)
  const threads = Boolean(workers || dedicated)
  const others = Boolean(workers?.agent_signin)
  return useMemo(() => {
    const thisMac = macSettingsHere()
    const pages: Partial<Record<SectionId, boolean>> = {
      integrations: !onOwnServer(), // each of them sends to an address on the internet
      share,
      'memory-folders': folders,
      limits,
      'thread-sessions': threads,
      'other-agents': others,
      'work-wording': work,
      shortcuts: wide,
    }
    const iphone = isNativeShell()
    const macApp = !iphone && detectShell() === 'desktop'
    const needs: Record<Need, boolean> = {
      phone: !wide,
      computer: !phone,
      iphone,
      macApp,
      browser: !iphone && !macApp,
      voice,
      handsfree: voice && handsfreeHere(),
      settingsLock: mac?.includes(SETTINGS_LOCK_FEATURE) ?? false,
      alwaysAllow: mac?.includes(ALWAYS_ALLOW_FEATURE) ?? false,
    }
    const available = (id: SectionId) => pages[id] ?? (thisMac || !id.startsWith('mac-'))
    // once it has answered, a row this Mac app does not have is not offered
    const lacks = new Set(macRows ? MAC_SETTING_KEYS.filter((k) => !macRows.has(k)).map(macAnchor) : [])
    return {
      available,
      thisMac,
      settings: SETTINGS_INDEX.filter(
        (e) =>
          available(e.section) && (!e.needs || needs[e.needs]) && (e.offered?.() ?? true) && !lacks.has(e.anchor ?? ''),
      ),
    }
  }, [wide, phone, share, folders, voice, limits, threads, others, work, mac, macRows])
}
