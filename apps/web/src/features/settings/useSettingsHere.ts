// Which settings this device has right now. The Settings pages, the search and the palette all ask here, so none offers a page or a
// setting that is not there.
import {
  ALWAYS_ALLOW_FEATURE,
  MEMORY_ROOTS_FEATURE,
  SETTINGS_LOCK_FEATURE,
  SHARE_FEATURE,
  VOICE_LOCAL_FEATURE,
} from '@talos-app/protocol'
import { useMemo } from 'react'
import { useTalos } from '../../lib/client.ts'
import { detectShell } from '../../lib/native/detect.ts'
import { isNativeShell } from '../../lib/native.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { useWorkersStatus } from '../thread-sessions/store.ts'
import type { SectionId } from './groups.ts'
import { type Need, SETTINGS_INDEX, type SettingEntry } from './settingsIndex.ts'
import { PHONE_QUERY, useMediaQuery } from './useMedia.ts'

export function useSettingsHere(): { available: (id: SectionId) => boolean; settings: readonly SettingEntry[] } {
  const wide = useMediaQuery('(min-width: 768px)')
  const phone = useMediaQuery(PHONE_QUERY)
  const workers = useWorkersStatus()
  const dedicated = useTalos((s) => s.config?.dedicated?.enabled)
  const work = useTalos((s) => Boolean(s.config?.work))
  const share = useFeature(SHARE_FEATURE) !== 'off'
  const folders = useFeature(MEMORY_ROOTS_FEATURE) !== 'off'
  const voice = useFeature(VOICE_LOCAL_FEATURE) !== 'off'
  const mac = useTalos((s) => s.presence.features)
  const limits = Boolean(workers?.supported)
  const threads = Boolean(workers || dedicated)
  return useMemo(() => {
    const pages: Partial<Record<SectionId, boolean>> = {
      share,
      'memory-folders': folders,
      limits,
      'thread-sessions': threads,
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
      settingsLock: mac?.includes(SETTINGS_LOCK_FEATURE) ?? false,
      alwaysAllow: mac?.includes(ALWAYS_ALLOW_FEATURE) ?? false,
    }
    const available = (id: SectionId) => pages[id] ?? true
    return {
      available,
      settings: SETTINGS_INDEX.filter(
        (e) => available(e.section) && (!e.needs || needs[e.needs]) && (e.offered?.() ?? true),
      ),
    }
  }, [wide, phone, share, folders, voice, limits, threads, work, mac])
}
