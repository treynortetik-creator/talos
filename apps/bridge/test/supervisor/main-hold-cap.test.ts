// #371 item 3 (R2-17): the app rewrites its hold every 30 s, so the 15-minute cap must run from the hold's FIRST time, which the app now
// carries in a SEPARATE file (`run/main-sdk-switch-first`, epoch ms), so the switch file stays the bare word an older bridge reads. With no
// first-time file the file's mtime is the time, as before.

import { Database } from 'bun:sqlite'
import { afterEach, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { heldForSwitch, replayMainInbound, SWITCH_HOLD_CAP_LINE } from '../../src/main-inbound.ts'
import {
  APP_HOLD_LOCKED_MAX_AGE_MS,
  APP_HOLD_WORD,
  MAIN_SWITCH_FILE,
  MAIN_SWITCH_FIRST_FILE,
  MAIN_SWITCH_TOLD_FILE,
  mainSwitchPending,
} from '../../src/main-wake.ts'
import { macAppHome } from '../../src/supervisor/main-config.ts'

const MIN = 60_000
const homes: string[] = []
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true })
})
function home() {
  const h = mkdtempSync(join(tmpdir(), 'hold-cap-'))
  mkdirSync(join(h, 'run'), { recursive: true })
  homes.push(h)
  return h
}
/** The app's write at wall time `at`: the bare word, and (when `first` is given) the first-time file, both stamped `at`. */
function appWrites(h: string, at: number, first?: number) {
  const path = join(h, MAIN_SWITCH_FILE)
  writeFileSync(path, APP_HOLD_WORD)
  utimesSync(path, new Date(at), new Date(at))
  if (first !== undefined) {
    const f = join(h, MAIN_SWITCH_FIRST_FILE)
    writeFileSync(f, String(first))
    utimesSync(f, new Date(at), new Date(at))
  }
}

it('a hold refreshed every 30 s expires 15 minutes after its FIRST time, not its last write', () => {
  const h = home()
  const t0 = 1_800_000_000_000
  for (let s = 0; s <= 14 * 60 + 30; s += 30) {
    appWrites(h, t0 + s * 1000, t0)
    expect(mainSwitchPending(h, t0 + s * 1000, true, true)).toBe(true)
  }
  appWrites(h, t0 + 15 * MIN + 30_000, t0) // freshly written, but the switch began 15.5 minutes ago
  expect(mainSwitchPending(h, t0 + 15 * MIN + 30_000, true, true)).toBe(false)
})

it('the switch file stays the bare word, so an older bridge (exact-match reader) still sees the hold', () => {
  const h = home()
  const t0 = 1_800_000_000_000
  appWrites(h, t0, t0)
  expect(readFileSync(join(h, MAIN_SWITCH_FILE), 'utf8').trim()).toBe('queue') // what an older bridge compares against
  expect(mainSwitchPending(h, t0 + 60_000, true, true)).toBe(true)
})

it('a first-time file left from an earlier switch (older than the hold by more than 120 s) is ignored', () => {
  const h = home()
  const t0 = 1_800_000_000_000
  appWrites(h, t0, t0 - 30 * MIN) // a leftover claiming the switch began 30 minutes ago
  const f = join(h, MAIN_SWITCH_FIRST_FILE)
  utimesSync(f, new Date(t0 - 30 * MIN), new Date(t0 - 30 * MIN))
  expect(mainSwitchPending(h, t0 + 60_000, true, true)).toBe(true) // the hold's own time counts
})

it('a first time in the future is audited once and the file time counts', () => {
  const h = home()
  const t0 = 1_800_000_000_000
  appWrites(h, t0, t0 + 10 * MIN)
  const heard: string[] = []
  expect(mainSwitchPending(h, t0 + 60_000, true, true, (e) => heard.push(e))).toBe(true)
  mainSwitchPending(h, t0 + 60_000, true, true, (e) => heard.push(e))
  expect(heard).toEqual(['main_stamp_in_future'])
})

it('the old bare `queue` is still read: the file time is its time, as before', () => {
  const h = home()
  const t0 = 1_800_000_000_000
  appWrites(h, t0)
  expect(mainSwitchPending(h, t0 + 14 * MIN, true, true)).toBe(true)
  expect(mainSwitchPending(h, t0 + APP_HOLD_LOCKED_MAX_AGE_MS + 1, true, true)).toBe(false)
  expect(mainSwitchPending(h, t0 + 200_000, true, false)).toBe(false) // lock free: a left file
})

it('a hold whose first time is not usable falls back to the file time', () => {
  const h = home()
  const t0 = 1_800_000_000_000
  appWrites(h, t0)
  writeFileSync(join(h, MAIN_SWITCH_FIRST_FILE), 'nonsense')
  expect(mainSwitchPending(h, t0 + 60_000, true, true)).toBe(true) // an unreadable first time: the file time counts
  writeFileSync(join(h, MAIN_SWITCH_FILE), 'queue nonsense')
  expect(mainSwitchPending(h, t0, true, true)).toBe(false) // an unknown shape is no hold
})

function fakeCtx(h: string, clock: { t: number }, send: () => Promise<void> = async () => {}) {
  const notices: string[] = []
  const ctx = {
    paths: { home: h },
    clock: { now: () => clock.t },
    log: { warn: () => {} },
    config: { config: { default_thread: 'main' }, thread: () => undefined },
    store: {
      addMessage: (m: { text: string }) => notices.push(m.text),
      outboxGet: () => undefined,
      deleteMessage: () => {},
    },
    transport: { sendDurable: send },
  }
  return { ctx: ctx as never, notices }
}
const settle = () => new Promise((r) => setTimeout(r, 5))

it('at 15 minutes the owner is told once, however long the switch keeps waiting; an independent switch has a fresh deadline', async () => {
  const h = home()
  const t0 = 1_800_000_000_000
  const clock = { t: t0 }
  const { ctx, notices } = fakeCtx(h, clock)
  const tick = (s: number, first: number) => {
    clock.t = t0 + s * 1000
    appWrites(h, clock.t, first)
    return heldForSwitch(ctx, true, true, clock.t)
  }
  for (let s = 0; s <= 14 * 60; s += 30) expect(tick(s, t0)).toBe(true)
  await settle()
  expect(notices).toEqual([]) // nothing said inside the cap
  for (let s = 15 * 60 + 30; s <= 40 * 60; s += 30) expect(tick(s, t0)).toBe(false) // released, and the switch still waits
  await settle()
  expect(notices).toEqual([SWITCH_HOLD_CAP_LINE]) // once, not at every refresh

  // an independent switch starts later with its own first time: held again, with its own 15 minutes
  const t1 = t0 + 60 * MIN
  expect(tick(60 * 60, t1)).toBe(true)
  expect(tick(60 * 60 + 14 * 60, t1)).toBe(true)
  await settle()
  expect(notices.length).toBe(1)
  expect(tick(60 * 60 + 16 * 60, t1)).toBe(false)
  await settle()
  expect(notices).toEqual([SWITCH_HOLD_CAP_LINE, SWITCH_HOLD_CAP_LINE]) // told once for the second switch too
})

it('a notice the transport did not take is tried again at the next look, and not twice while one is in flight', async () => {
  const h = home()
  const t0 = 1_800_000_000_000
  const clock = { t: t0 + 20 * MIN }
  let fail = true
  let release: () => void = () => {}
  const gate = new Promise<void>((r) => {
    release = r
  })
  const sends: number[] = []
  const { ctx } = fakeCtx(h, clock, async () => {
    sends.push(1)
    if (fail) throw new Error('down')
    await gate
  })
  appWrites(h, clock.t, t0)
  expect(heldForSwitch(ctx, true, true, clock.t)).toBe(false)
  await settle()
  expect(sends.length).toBe(1)
  expect(existsSync(join(h, MAIN_SWITCH_TOLD_FILE))).toBe(false) // the post failed: not marked as told
  fail = false
  heldForSwitch(ctx, true, true, clock.t) // retried
  heldForSwitch(ctx, true, true, clock.t) // in flight: no second post
  await settle()
  expect(sends.length).toBe(2)
  release()
  await settle()
  expect(readFileSync(join(h, MAIN_SWITCH_TOLD_FILE), 'utf8').trim()).toBe(String(t0))
  heldForSwitch(ctx, true, true, clock.t)
  await settle()
  expect(sends.length).toBe(2) // told: not again
})

it('a told hold stays told across a bridge restart (the mark is a file, not memory)', async () => {
  const h = home()
  const t0 = 1_800_000_000_000
  writeFileSync(join(h, MAIN_SWITCH_TOLD_FILE), String(t0))
  const { ctx, notices } = fakeCtx(h, { t: t0 + 20 * MIN })
  appWrites(h, t0 + 20 * MIN, t0)
  expect(heldForSwitch(ctx, true, true, t0 + 20 * MIN)).toBe(false)
  await settle()
  expect(notices).toEqual([])
})

// skip: the bridge reads the app's lock path from the real home, and only a Mac is a Mac app home
it.skipIf(process.platform !== 'darwin')('the poll tells the owner at 15 minutes with nothing queued', async () => {
  const userHome = mkdtempSync(join(tmpdir(), 'hold-cap-user-'))
  homes.push(userHome)
  const h = macAppHome(userHome)
  mkdirSync(join(h, 'run'), { recursive: true })
  const now = Date.now()
  appWrites(h, now, now - 20 * MIN)
  const homeWas = process.env.HOME
  process.env.HOME = userHome
  try {
    const { ctx, notices } = fakeCtx(h, { t: now })
    ;(ctx as unknown as { mode: string; env: object; store: object }).mode = 'live'
    ;(ctx as unknown as { env: object }).env = {}
    ;(ctx as unknown as { store: object }).store = {
      db: new Database(':memory:'),
      addMessage: (m: { text: string }) => notices.push(m.text),
      outboxGet: () => undefined,
      deleteMessage: () => {},
    }
    await replayMainInbound(ctx, async () => true)
    await settle()
    expect(notices).toEqual([SWITCH_HOLD_CAP_LINE])
  } finally {
    if (homeWas === undefined) delete process.env.HOME
    else process.env.HOME = homeWas
  }
})
