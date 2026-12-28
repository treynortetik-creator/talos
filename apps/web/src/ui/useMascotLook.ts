import { useEffect, useState, useSyncExternalStore } from 'react'
import { PHONE_QUERY } from '../features/settings/useMedia.ts'
import { idleVariety, type MascotState, type Pose, statePose } from './mascotClips.ts'

const setting = 'talos-seasonal-looks'
function subscribeLook(update: () => void) {
  const storage = (e: StorageEvent) => {
    if (e.key === null || e.key === setting) update()
  }
  window.addEventListener(setting, update)
  window.addEventListener('storage', storage)
  return () => {
    window.removeEventListener(setting, update)
    window.removeEventListener('storage', storage)
  }
}
function seasonalLooks() {
  try {
    return localStorage.getItem(setting) !== 'off'
  } catch {
    return true
  }
}
export const useSeasonalLooks = () => useSyncExternalStore(subscribeLook, seasonalLooks, () => true)
/** Seasonal looks are for wide screens: on a phone layout the plain poses play, whatever the setting says. */
export function useSeasonalActive() {
  const on = useSeasonalLooks()
  const phone = usePhoneLayout()
  return on && !phone
}
function onPhoneChange(update: () => void) {
  const query = typeof matchMedia === 'function' && matchMedia(PHONE_QUERY)
  if (!query) return () => {}
  query.addEventListener?.('change', update)
  return () => query.removeEventListener?.('change', update)
}
function phoneNow() {
  try {
    return typeof matchMedia === 'function' && matchMedia(PHONE_QUERY).matches
  } catch {
    return false
  }
}
export const usePhoneLayout = () => useSyncExternalStore(onPhoneChange, phoneNow, () => false)
export function setSeasonalLooks(on: boolean) {
  try {
    if (on) localStorage.removeItem(setting)
    else localStorage.setItem(setting, 'off')
  } catch {}
  window.dispatchEvent(new Event(setting))
}

export function useLocalDate() {
  const [date, setDate] = useState(() => new Date())
  useEffect(() => {
    const tomorrow = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1)
    const update = () => setDate(new Date())
    const timer = setTimeout(update, tomorrow.getTime() - Date.now())
    document.addEventListener('visibilitychange', update)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', update)
    }
  }, [date])
  return date
}

type Posture = 'standing' | 'lie_down' | 'sleep_breathe' | 'get_up'
/** `still`: nobody is here to see it, so no new idle move begins. */
export function useMascotPose(state: MascotState, moving: boolean, still: boolean) {
  const sleeping = state === 'sleeping'
  const [posture, setPosture] = useState<Posture>(sleeping ? 'sleep_breathe' : 'standing')
  const [idle, setIdle] = useState(-1)
  // Resolve a change of target before mounting media. A request during a one-shot
  // waits for its end, so reversing direction always starts from a matching pose.
  if (!moving) {
    const still = sleeping ? 'sleep_breathe' : 'standing'
    if (posture !== still) setPosture(still)
  } else if (sleeping && posture === 'standing') setPosture('lie_down')
  else if (!sleeping && posture === 'sleep_breathe') setPosture('get_up')
  const resting = moving && posture === 'standing' && state === 'pleased'
  useEffect(() => {
    if (!resting) setIdle(-1)
  }, [resting])
  useEffect(() => {
    if (!resting || still) return
    let timer: ReturnType<typeof setTimeout>
    function schedule() {
      timer = setTimeout(
        () => {
          setIdle((i) => (i + 1) % idleVariety.length)
          schedule()
        },
        12_000 + Math.random() * 23_000,
      )
    }
    schedule()
    return () => clearTimeout(timer)
  }, [resting, still])
  let pose: Pose = statePose[state]
  if (moving && posture !== 'standing') pose = posture
  else if (resting && idle >= 0) pose = idleVariety[idle] ?? 'idle'
  function ended() {
    if (posture === 'lie_down') setPosture('sleep_breathe')
    if (posture === 'get_up') setPosture('standing')
  }
  return { pose, ended }
}
