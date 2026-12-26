// The page's copy of the Mac's settings (`mac_settings`), and the changes it is waiting on. Memory only: a Mac row's value
// never goes into the address, storage, a log or a report. The Mac app is the truth and the page never works out a value:
// a row shows the owner's choice while its own set waits for an answer, and the newest list otherwise.
import {
  type MAC_SETTING_REASONS,
  type MacSettingKey,
  type MacSettingsRowValueT,
  newUlid,
  type WebToNativeT,
} from '@talos-app/protocol'
import { useSyncExternalStore } from 'react'
import { getShell } from '../../../lib/native/shell.ts'

/** How long the Mac may take to answer before the page says so. */
export const MAC_WAIT_MS = 5000

export type MacFailure = (typeof MAC_SETTING_REASONS)[number] | 'no_answer'
export type MacValue = MacSettingsRowValueT['value']
type Held = { req: string; value: MacValue }
export type MacState = {
  /** null before the first answer. */
  rows: ReadonlyMap<MacSettingKey, MacSettingsRowValueT> | null
  /** The last `mac_settings_get` got no answer in time. */
  silent: boolean
  held: Partial<Record<MacSettingKey, Held>>
  errors: Partial<Record<MacSettingKey, MacFailure>>
}

const EMPTY: MacState = { rows: null, silent: false, held: {}, errors: {} }
let state = EMPTY
let rev = -1
let askTimer: ReturnType<typeof setTimeout> | undefined
/** The wait for each row's latest set. */
const waits = new Map<MacSettingKey, ReturnType<typeof setTimeout>>()
const subs = new Set<() => void>()

function put(next: Partial<MacState>) {
  state = { ...state, ...next }
  for (const s of subs) s()
}
const without = <T>(o: Partial<Record<MacSettingKey, T>>, key: MacSettingKey) => {
  const { [key]: _gone, ...rest } = o
  return rest as Partial<Record<MacSettingKey, T>>
}

export const macSettings = () => state
export function useMacSettings(): MacState {
  return useSyncExternalStore((cb) => {
    subs.add(cb)
    return () => void subs.delete(cb)
  }, macSettings)
}

/** What the control shows: the held change, else what the Mac last said. */
export const shownValue = (s: MacState, key: MacSettingKey): MacValue | undefined =>
  s.held[key] ? s.held[key].value : s.rows?.get(key)?.value

/** Forget everything (tests, and a new shell). */
export function resetMacSettings() {
  clearTimeout(askTimer)
  for (const t of waits.values()) clearTimeout(t)
  waits.clear()
  rev = -1
  put(EMPTY)
}

const send = (m: WebToNativeT) => getShell()?.bridge.send(m) === true

export function requestMacSettings() {
  clearTimeout(askTimer)
  put({ silent: false })
  askTimer = setTimeout(() => put({ silent: true }), MAC_WAIT_MS)
  if (!send({ type: 'mac_settings_get' })) {
    clearTimeout(askTimer)
    put({ silent: true })
  }
}

/** The refusals said so far: they go when the person leaves the tab. */
export const forgetMacErrors = () => put({ errors: {} })

/** What an error is about: a newer list that changes any of it has made the error old news. */
const changed = (a?: MacSettingsRowValueT, b?: MacSettingsRowValueT) =>
  a?.value !== b?.value || a?.note !== b?.note || a?.locked !== b?.locked

/** The shell's `mac_settings`. An equal `rev` is the same content (the answer to a get), a lower one is old. A waiting row
 *  keeps showing its choice (`shownValue`), with this list's note and lock. */
export function takeMacSettings(nextRev: number, list: readonly MacSettingsRowValueT[]) {
  if (nextRev < rev) return
  clearTimeout(askTimer)
  rev = nextRev
  const rows = new Map(list.map((r) => [r.key, r]))
  let { errors } = state
  // news about a row since it was refused (or looked lost): the reason is out of date
  for (const key of Object.keys(errors) as MacSettingKey[])
    if (changed(rows.get(key), state.rows?.get(key))) errors = without(errors, key)
  put({ rows, errors, silent: false })
}

/** The shell's `mac_settings_result`, or the end of the wait. Only a row's latest request releases it or says why it
 *  failed. No value is written: the lists have it. */
export function takeMacResult(req: string, reason?: MacFailure) {
  const key = (Object.keys(state.held) as MacSettingKey[]).find((k) => state.held[k]?.req === req)
  if (!key) return
  clearTimeout(waits.get(key))
  put({
    held: without(state.held, key),
    errors: reason === undefined ? state.errors : { ...state.errors, [key]: reason },
  })
}

/**
 * Change one row. Sends before it returns, so a call from the owner's click or key reaches the Mac app inside that click:
 * never call this from a timer or after a wait.
 */
export function setMacSetting(key: MacSettingKey, value: MacValue) {
  const req = newUlid()
  const posted = send({ type: 'mac_settings_set', req, key, value } as WebToNativeT)
  clearTimeout(waits.get(key))
  if (!posted) {
    put({ held: without(state.held, key), errors: { ...state.errors, [key]: 'not_available' } })
    return
  }
  waits.set(
    key,
    setTimeout(() => takeMacResult(req, 'no_answer'), MAC_WAIT_MS),
  )
  put({ held: { ...state.held, [key]: { req, value } }, errors: without(state.errors, key) })
}
