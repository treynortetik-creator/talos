// The Calendar Apps Script (spec 7.6), shipped as a template. Like the Gmail script, the rendered text holds a one-time
// claim code and never a live signing secret. `claim_` and `post_` are inlined (the spec shows them as shorthand), and each
// changed item carries a version combining the state hash and the batch revision for the normalizer’s dedup key.
import { jsLiteral } from '../gmail/apps-script.ts'

const TEMPLATE = `/**
 * Talos Calendar
 * 1. Next to Services, click +, choose Google Calendar API and click Add.
 * 2. Select install, then click Run and Allow.
 */
const TALOS = {
  HOOK_URL: '{{HOOK_URL}}', // https://<host>/hook/gcal/<connection_id>
  CLAIM_CODE: '{{CLAIM_CODE}}', // single use; useless after install
  DAYS_AHEAD: 14,
  STARTING_MIN: 15,
  MAX_EVENTS: 80,
}
function install() {
  if (typeof Calendar === 'undefined') throw new Error('Talos: click + next to Services, add Google Calendar API, then run install again.')
  claim_()
  ScriptApp.getProjectTriggers().forEach((t) => ScriptApp.deleteTrigger(t))
  ScriptApp.newTrigger('sync').forUserCalendar(Session.getActiveUser().getEmail()).onEventUpdated().create()
  ScriptApp.newTrigger('sync').timeBased().everyMinutes(5).create()
  run_(true) // first run records state silently
  console.log('Talos: installed.')
}
function uninstall() {
  ScriptApp.getProjectTriggers().forEach((t) => ScriptApp.deleteTrigger(t))
  PropertiesService.getScriptProperties().deleteAllProperties()
  console.log('Talos: removed. Delete the connection in the app too.')
}
function claim_() {
  const p = PropertiesService.getScriptProperties()
  if (p.getProperty('TALOS_SECRET')) return
  const r = UrlFetchApp.fetch(TALOS.HOOK_URL + '/claim', {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({ claim_code: TALOS.CLAIM_CODE }),
    muteHttpExceptions: true,
  })
  if (r.getResponseCode() !== 200)
    throw new Error('Talos: claim failed (' + r.getResponseCode() + '). Make a fresh script in the app.')
  p.setProperty('TALOS_SECRET', JSON.parse(r.getContentText()).secret)
}
/** Trigger handler. Apps Script passes an event object to every trigger handler: never treat it as a flag. */
function sync() {
  run_(false)
}
// CalendarApp exposes only the shared iCalUID. The Calendar API gives each instance an id that survives moves.
function startMillis_(start, cal) {
  return start.dateTime ? Date.parse(start.dateTime) : Utilities.parseDate(start.date, cal.getTimeZone(), 'yyyy-MM-dd').getTime()
}
function occurrenceIds_(cal, now, end, keyOf) {
  const ids = {}
  const query = {
    singleEvents: true, timeMin: new Date(now).toISOString(), timeMax: new Date(end).toISOString(),
    fields: 'nextPageToken,items(id,iCalUID,start,recurringEventId)',
  }
  do {
    const page = Calendar.Events.list('primary', query)
    for (const event of page.items || []) {
      if (event.recurringEventId) ids[keyOf(event.iCalUID, startMillis_(event.start, cal))] = event.id
    }
    query.pageToken = page.nextPageToken
  } while (query.pageToken)
  return ids
}
function occurrence_(cal, instanceId) {
  let event
  try {
    event = Calendar.Events.get('primary', instanceId)
  } catch (err) {
    if (err.details && (err.details.code === 404 || err.details.code === 410)) return null
    throw err // retry on the next sync without committing state
  }
  if (event.status === 'cancelled') return null
  const start = startMillis_(event.start, cal)
  // Read the same CalendarApp fields used for in-window changes, including the owner's response.
  const found = cal.getEvents(new Date(start), new Date(start + 1000))
    .find((e) => e.getId() === event.iCalUID && e.getStartTime().getTime() === start)
  if (!found) throw new Error('Talos: calendar changed during lookup. Retrying next sync.')
  return found
}
function run_(silent) {
  const lock = LockService.getScriptLock()
  if (!lock.tryLock(5000)) return
  try {
    const p = PropertiesService.getScriptProperties()
    const secret = p.getProperty('TALOS_SECRET')
    if (!secret) throw new Error('Talos: not installed. Run install.')
    const prev = JSON.parse(p.getProperty('TALOS_STATE') || '{}') // key -> [hash, startEpochMin, startingSent, idHash, millisWithinMinute?, instanceId?]
    const startOf = (entry) => entry[1] * 6e4 + (entry[4] || 0) // older records have minute precision
    const prevIds = JSON.parse(p.getProperty('TALOS_IDS') || '{}') // idHash -> the event id, to look a vanished event up
    const idOf = {}
    const now = Date.now(),
      end = now + TALOS.DAYS_AHEAD * 864e5
    const cal = CalendarApp.getDefaultCalendar()
    const events = cal.getEvents(new Date(now), new Date(end)).slice(0, TALOS.MAX_EVENTS)
    const lastStart = events.length === TALOS.MAX_EVENTS ? events[events.length - 1].getStartTime().getTime() : end
    const md5 = (s) => Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, s))
    const keyOf = (id, start) => md5(id + '|' + start).slice(0, 12)
    let occurrenceIds
    const next = {},
      items = [],
      fresh = []
    events.forEach((e) => {
      const start = e.getStartTime().getTime()
      const key = keyOf(e.getId(), start)
      const idh = md5(e.getId()).slice(0, 6)
      idOf[idh] = e.getId()
      const h = md5([e.getTitle(), start, e.getEndTime().getTime(), e.getLocation(), e.getMyStatus()].join('|')).slice(
        0,
        10,
      )
      const old = prev[key]
      const info = {
        event_key: key,
        event_id: e.getId(),
        version: h,
        title: e.getTitle(),
        start: e.getStartTime().toISOString(),
        end: e.getEndTime().toISOString(),
        location: e.getLocation(),
        status: String(e.getMyStatus()),
        organizer: (e.getCreators() || [])[0] || '',
      }
      let startingSent = old ? old[2] : 0
      // a key not seen before: an invite, or a known event at a new time (decided below, once the vanished keys are known)
      if (!old) fresh.push({ idh: idh, info: info, invited: String(e.getMyStatus()) === 'INVITED' })
      else if (old[0] !== h) items.push(Object.assign({ change: 'changed' }, info))
      if (!startingSent && start > now && start - now <= TALOS.STARTING_MIN * 6e4) {
        items.push(Object.assign({ change: 'starting' }, info))
        if (!silent) startingSent = 1 // the silent first run posts nothing: the reminder is still owed
      }
      next[key] = [h, Math.floor(start / 6e4), startingSent, idh, start % 6e4]
      if (e.isRecurringEvent()) {
        // Only list instances when a new slot enters the scan (including upgrades from older state).
        const knownId = old && old[5]
        if (!knownId && !occurrenceIds) occurrenceIds = occurrenceIds_(cal, now, end, keyOf)
        next[key].push(knownId || occurrenceIds[key] || null)
      }
    })
    // Vanished = known before, inside the window, not past the last fetched event (events cut by the cap aren't vanished).
    const gone = Object.keys(prev).filter((k) => {
      const st = startOf(prev[k])
      return !next[k] && st > now && st <= lastStart
    })
    // A reschedule changes the slot key. Match the exact occurrence before treating a fresh slot as an invite.
    fresh.forEach((f) => {
      const instanceId = next[f.info.event_key][5]
      const match = instanceId === null ? -1 : gone.findIndex((k) => prev[k][3] === f.idh && prev[k][5] === instanceId)
      if (match >= 0) {
        items.push(Object.assign({ change: 'changed', previous_key: gone[match] }, f.info))
        gone.splice(match, 1)
      } else if (f.invited) items.push(Object.assign({ change: 'invite' }, f.info))
    })
    // Check vanished slots even when a sibling is still in view. A move can cross either scan limit.
    gone.forEach((k) => {
      const instanceId = prev[k][5]
      if (instanceId === null) return // the two calendar reads disagreed, so this occurrence was never identified
      const id = prevIds[prev[k][3]]
      let e = instanceId ? occurrence_(cal, instanceId) : id && cal.getEventById(id)
      // Older state can identify the series only. A live series tells us nothing about this slot.
      if (!instanceId && e && e.isRecurringEvent()) return
      // getEventById may still hand back a deleted event; getEvents never lists one. Found only when the calendar lists it.
      if (e && !instanceId) {
        const from = e.getStartTime()
        const to = new Date(Math.max(e.getEndTime().getTime(), from.getTime() + 1))
        if (!cal.getEvents(from, to).some((x) => x.getId() === id)) e = null
      }
      if (!e) return items.push({ change: 'cancelled', event_key: k })
      const start = e.getStartTime().getTime()
      if (keyOf(e.getId(), start) === k) {
        next[k] = prev[k] // still where it was: just not fetched (the cap)
        return
      }
      items.push({
        change: 'changed',
        previous_key: k,
        event_key: keyOf(e.getId(), start),
        event_id: e.getId(),
        version: md5([e.getTitle(), start, e.getEndTime().getTime(), e.getLocation(), e.getMyStatus()].join('|')).slice(0, 10),
        title: e.getTitle(),
        start: e.getStartTime().toISOString(),
        end: e.getEndTime().toISOString(),
        location: e.getLocation(),
        status: String(e.getMyStatus()),
        organizer: (e.getCreators() || [])[0] || '',
      })
    })
    // A future entry beyond the last scanned start may return when the calendar thins out.
    if (events.length === TALOS.MAX_EVENTS) {
      Object.keys(prev).forEach((k) => {
        if (!next[k] && startOf(prev[k]) > lastStart) next[k] = prev[k]
      })
    }
    let json = JSON.stringify(next)
    const keys = Object.keys(next).sort((a, b) => startOf(next[b]) - startOf(next[a])) // farthest first
    while (json.length >= 8500 && keys.length) {
      delete next[keys.shift()]
      json = JSON.stringify(next)
    } // 9 KB property cap
    const ids = {}
    Object.keys(next).forEach((k) => (ids[next[k][3]] = idOf[next[k][3]] || prevIds[next[k][3]]))
    let idsJson = JSON.stringify(ids)
    Object.keys(ids).forEach((i) => {
      if (idsJson.length >= 8500) {
        delete ids[i]
        idsJson = JSON.stringify(ids)
      }
    }) // an event without its id is read as cancelled if it vanishes
    const state = { TALOS_IDS: idsJson, TALOS_STATE: json }
    if (!silent && items.length) {
      // A return to the same room or time repeats the hash. Advance the revision with the saved state only after
      // a 2xx, so a retry keeps its version even when the webhook id changes. Keep the hash for edits between tries.
      const revision = Number(p.getProperty('TALOS_REVISION') || 0) + 1
      items.forEach((item) => {
        if (item.change === 'changed') item.version += '_' + revision.toString(36)
      })
      state.TALOS_REVISION = String(revision)
      const code = post_(JSON.stringify({ v: 1, account: Session.getActiveUser().getEmail(), items: items }), secret)
      if (code < 200 || code >= 300) return // keep the old state: the next run sends these changes again
    }
    p.setProperties(state)
  } finally {
    lock.releaseLock()
  }
}
function post_(payload, secret) {
  const id = 'gc_' + Utilities.getUuid()
  const ts = String(Math.floor(Date.now() / 1000))
  const key = Utilities.base64Decode(secret.slice(secret.indexOf('_') + 1)) // drop the "<prefix>_" the relay adds
  const mac = Utilities.computeHmacSignature(
    Utilities.MacAlgorithm.HMAC_SHA_256,
    Utilities.newBlob(id + '.' + ts + '.' + payload).getBytes(),
    key,
  )
  return UrlFetchApp.fetch(TALOS.HOOK_URL, {
    method: 'post',
    contentType: 'application/json; charset=utf-8',
    payload: Utilities.newBlob(payload).getBytes(),
    muteHttpExceptions: true,
    headers: { 'webhook-id': id, 'webhook-timestamp': ts, 'webhook-signature': 'v1,' + Utilities.base64Encode(mac) },
  }).getResponseCode()
}
`

export type GcalScriptVars = { hookUrl: string; claimCode: string }

export function renderGcalScript(vars: GcalScriptVars): string {
  let url: URL
  try {
    url = new URL(vars.hookUrl)
  } catch {
    throw new Error('hookUrl is not a URL')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('hookUrl must be http(s)')
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(vars.claimCode)) throw new Error('claimCode has an unexpected shape')
  const values: Record<string, string> = { HOOK_URL: vars.hookUrl, CLAIM_CODE: vars.claimCode }
  return TEMPLATE.replace(/'\{\{(HOOK_URL|CLAIM_CODE)\}\}'/g, (_m, k: string) => jsLiteral(values[k] as string))
}
