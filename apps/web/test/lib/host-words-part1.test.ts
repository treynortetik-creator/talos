// The first-week screens in the agent's computer's own words (lib/hostWords.ts): a Mac reads every sentence exactly as it
// did, byte for byte; a computer not known yet never reads "Mac". An older bridge may still say 'windows' or 'linux': those
// read as a computer not known yet.
import type { Host, WorkerStatusItemT } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { collapseLine } from '../../src/features/cards/logic.ts'
import { uploadFailureNote } from '../../src/features/composer/uploadError.ts'
import { bannerFor, healthNotes, healthRows, macMessage } from '../../src/features/health/rows.ts'
import { WORKER_ERROR_TEXT, workerErrorText, workerLine } from '../../src/features/thread-sessions/store.ts'
import { sessionWords } from '../../src/features/thread-sessions/words.ts'
import { TalosClientError } from '../../src/lib/client.ts'
import { hostSteps, PAIR_WAYS, placeWords } from '../../src/lib/hostWords.ts'
import { HttpError } from '../../src/lib/http.ts'
import { statusOf } from '../health/status.ts'

const OTHERS: Array<Host | null> = [null]
// the protocol's Host still has these two: an older bridge may send them, and they must read as an unknown computer
const OLD_BRIDGE_HOSTS: Host[] = ['windows', 'linux']
const MAC_WORD = /\bMac\b/

describe('placeWords', () => {
  it('a Mac keeps the very same text', () => {
    for (const t of ['Your Mac is offline.', 'Answer it at the Mac.', 'in a terminal on a Mac', 'Mac offline'])
      expect(placeWords(t, 'mac')).toBe(t)
  })
  it('elsewhere only the place words change, and "Mac app" is never touched', () => {
    expect(placeWords('Your Mac is offline.', null)).toBe('Your computer is offline.')
    expect(placeWords('The Mac is offline.', null)).toBe('Your computer is offline.')
    expect(placeWords("Search is off: this Mac's SQLite has no FTS5", null)).toBe(
      "Search is off: this computer's SQLite has no FTS5",
    )
    expect(placeWords('Waiting for the Mac…', null)).toBe('Waiting for your computer…')
    expect(placeWords('Mac offline', null)).toBe('Computer offline')
    expect(placeWords('Update the Mac app', null)).toBe('Update the Mac app')
    expect(placeWords("Talos's Mac is offline. Try again when it is back.", null)).toBe(
      "Talos's computer is offline. Try again when it is back.",
    )
    expect(placeWords("Zoë's Mac is offline.", null)).toBe("Zoë's computer is offline.")
  })
  it("an older bridge's 'windows' or 'linux' reads exactly like a computer not known yet", () => {
    for (const h of OLD_BRIDGE_HOSTS)
      for (const t of ['Your Mac is offline.', 'The Mac is offline.', 'Mac offline', "Zoë's Mac is offline."])
        expect(placeWords(t, h), `${h} ${t}`).toBe(placeWords(t, null))
  })
})

describe("hostSteps: commands and controls in each host's words", () => {
  it("a Mac's sentences are the app's sentences as they were, byte for byte", () => {
    const m = hostSteps('mac')
    expect(m.keyFix).toBe("Your server turned away this Mac's key. Ask whoever runs your server to check the key.")
    expect(m.superseded).toBe(
      'Talos on the older computer reconnects on its own within a minute or two. If it does not, this Mac’s key is probably in use elsewhere, so it needs a new one. An Advanced step for whoever runs your server: on this Mac, run talos-app rotate.',
    )
    expect(m.asleep('7 days')).toBe(
      'Wake the Mac and open Talos on it: if your agent has stopped, choose Start my agent in the Talos menu bar. Your messages wait on the server for up to 7 days.',
    )
    expect(m.modQuiet).toBe('Check that Claude is still running on your Mac with the Talos mod loaded.')
    expect(m.loginProof).toBe(
      "This device couldn't prove its key. Open Talos on your Mac and connect this device again.",
    )
    expect(m.answerThere).toBe(
      'It stopped at a question only the Mac can answer. On your Mac, open Mac Permissions & Startup from the Talos menu bar, go to Advanced and press Show my agent’s screen. In Talos Terminal, pick this thread under Thread agents, and answer it there. Then press Restart here to start it again',
    )
    expect(m.lookThere).toBe(
      "It stopped for a reason this version doesn't know. On your Mac, open Mac Permissions & Startup from the Talos menu bar, go to Advanced and press Show my agent’s screen, to see what happened",
    )
    expect(m.rotate).toBe(
      'If you did not start Talos on a second computer on purpose, this Mac needs a new key. An Advanced step for whoever runs your server: on this Mac, run talos-app rotate.',
    )
    expect(m.dialogHere).toBe("This prompt can't be shown here. Answer it at the Mac.")
    expect(m.dialogExpired).toBe('Expired. Nobody answered in time; your agent is still waiting at the Mac.')
  })
  it('no other host reads "Mac" in any of them', () => {
    for (const h of OTHERS) {
      const s = hostSteps(h)
      for (const [k, v] of Object.entries(s)) {
        // an unknown host's pairing names every platform's way (a first pairing can't know which); nothing else says Mac
        const text = (typeof v === 'function' ? v('7 days') : v).replace(PAIR_WAYS, '')
        expect(text, `${h} ${k}`).not.toMatch(MAC_WORD)
      }
    }
  })
  it("an older bridge's 'windows' or 'linux' gets the unknown computer's sentences, never a Mac's", () => {
    const words = (h: Host | null) =>
      Object.entries(hostSteps(h)).map(([k, v]) => [k, typeof v === 'function' ? v('7 days') : v])
    for (const h of OLD_BRIDGE_HOSTS) expect(words(h), h).toEqual(words(null))
  })
})

describe('health', () => {
  const offline = statusOf({
    bridge: { online: false, last_seen: '2026-10-29T19:00:00.000Z', down_since: '2026-10-29T19:00:00.000Z' },
  })
  it("a Mac's rows and notes are as they were (the default, and said outright)", () => {
    for (const host of [undefined, 'mac' as const]) {
      const rows = healthRows(offline, { scheduler: undefined, ...(host ? { host } : {}) })
      expect(rows.find((r) => r.id === 'bridge')?.label).toBe('Talos on your Mac')
    }
    const noVoice = statusOf({ beat: { tts: false, sqlite: { fts5: false } } } as never)
    expect(healthNotes(noVoice, 'mac')).toEqual([
      'Voice replies need a TTS command on your Mac',
      "Search is off: this Mac's SQLite has no FTS5",
    ])
  })
  it('elsewhere the bridge row is Talos on your computer, and no row, note or banner says Mac', () => {
    const noVoice = statusOf({ beat: { tts: false, sqlite: { fts5: false } } } as never)
    for (const host of OTHERS) {
      const rows = healthRows(offline, { scheduler: undefined, host })
      expect(rows.find((r) => r.id === 'bridge')?.label).toBe('Talos on your computer')
      for (const r of rows) expect(`${r.label} ${r.detail}`).not.toMatch(MAC_WORD)
      for (const n of healthNotes(noVoice, host)) expect(n).not.toMatch(MAC_WORD)
      for (const kind of ['dropped', 'asleep', 'key_refused', 'mod_quiet', 'superseded'] as const) {
        const m = macMessage(kind, { host, nowMs: Date.parse('2026-10-29T20:00:00Z'), lastSeen: null })
        expect(`${m.cause} ${m.next}`, `${host} ${kind}`).not.toMatch(MAC_WORD)
      }
    }
    for (const h of OLD_BRIDGE_HOSTS) {
      expect(healthNotes(noVoice, h)).toEqual(healthNotes(noVoice, null))
      expect(healthRows(offline, { scheduler: undefined, host: h })).toEqual(
        healthRows(offline, { scheduler: undefined, host: null }),
      )
    }
  })
  it("a Mac's banner wording is unchanged, and a computer not known yet gets the plain key fix", () => {
    const refused = statusOf({
      bridge: { online: false, last_seen: null, down_since: null, auth_refused_at: '2026-10-29T19:00:00.000Z' },
    } as never)
    expect(bannerFor(refused, false)?.next).toBe(hostSteps('mac').keyFix)
    expect(bannerFor(refused, false, undefined, 'mac')?.text).toBe(
      "Your Mac is offline: the server turned away its key, so it can't connect.",
    )
    expect(bannerFor(refused, false, undefined, null)).toMatchObject({
      text: "Your computer is offline: the server turned away its key, so it can't connect.",
      next: "Your server turned away this computer's key. Ask whoever runs your server to check the key.",
    })
    for (const h of OLD_BRIDGE_HOSTS)
      expect(bannerFor(refused, false, undefined, h)).toEqual(bannerFor(refused, false, undefined, null))
  })
})

describe('thread sessions', () => {
  const item = (o: Partial<WorkerStatusItemT>) => ({ thread_id: 't1', state: 'failed', ...o }) as WorkerStatusItemT
  it("a Mac's reasons are the very same strings", () => {
    expect(workerErrorText('needs_mac', 'mac')).toBe(WORKER_ERROR_TEXT.needs_mac)
    expect(workerLine(item({ error: 'needs_mac' }))).toBe(WORKER_ERROR_TEXT.needs_mac)
    const w = sessionWords({ item: item({ error: 'needs_mac' }), now: 0, supervisorOnline: true })
    expect(w.short).toBe('Failed · needs the Mac')
  })
  it('an unknown computer never says Mac', () => {
    for (const host of OTHERS)
      for (const error of ['needs_mac', 'unknown', 'crash_loop'] as const) {
        expect(workerLine(item({ error }), host)).not.toMatch(MAC_WORD)
        const live = sessionWords({ item: item({ error }), now: 0, supervisorOnline: true, host })
        const away = sessionWords({ item: item({ error }), now: 0, supervisorOnline: false, host })
        for (const w of [live, away]) expect(`${w.short} ${w.long}`).not.toMatch(MAC_WORD)
      }
    const waiting = (host: Host | null) =>
      sessionWords({
        item: item({ state: 'busy', needs_you: { kind: 'login', since: '2026-10-29T19:00:00.000Z' } } as never),
        now: Date.parse('2026-10-29T20:00:00Z'),
        supervisorOnline: true,
        host,
      })
    expect(waiting(null).short).toBe('Needs you at your computer · login')
    for (const h of OLD_BRIDGE_HOSTS) expect(waiting(h), h).toEqual(waiting(null))
  })
})

describe('cards and uploads', () => {
  const resolvedDialog = { kind: 'dialog', state: 'resolved', created_at: '2026-10-29T19:00:00.000Z' } as never
  it("a Mac's lines are as they were", () => {
    expect(collapseLine(resolvedDialog, { agent: 'Talos', nowMs: 0 })).toBe('… Pressing the key on your Mac')
    expect(uploadFailureNote(new TalosClientError('device_not_pinned', 'device_not_pinned'), 'mac')).toMatch(
      /approved on the Mac yet/,
    )
  })
  it('elsewhere they name the computer', () => {
    for (const host of OTHERS) {
      const n = 'computer'
      expect(collapseLine(resolvedDialog, { agent: 'Talos', nowMs: 0, host })).toBe(`… Pressing the key on your ${n}`)
      const pin = uploadFailureNote(new TalosClientError('device_not_pinned', 'device_not_pinned'), host)
      expect(pin).toMatch(new RegExp(`approved on your ${n} yet`))
      expect(uploadFailureNote(new HttpError(507), host)).toMatch(new RegExp(`your ${n} is out of disk space`))
    }
  })
})
