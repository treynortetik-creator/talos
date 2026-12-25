// #371 item 3 (R2-17): the app rewrites its hold every 30 s, so the 15-minute cap must run from the hold's FIRST time, which the app now
// carries in a SEPARATE file (`run/main-sdk-switch-first`, epoch ms), so the switch file stays the bare word an older bridge reads. With no
// first-time file the file's mtime is the time, as before.

import { afterEach, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { heldForSwitch, SWITCH_HOLD_CAP_LINE } from '../../src/main-inbound.ts'
import {
  APP_HOLD_WORD,
  MAIN_SWITCH_FILE,
  MAIN_SWITCH_FIRST_FILE,
  MAIN_SWITCH_MAX_AGE_MS,
  MAIN_SWITCH_TOLD_FILE,
  mainSwitchPending,
} from '../../src/main-wake.ts'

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

it('a hold left by a supervisor that is gone, or not written again in time, no longer keeps messages from Main', () => {
  const h = home()
  const now = 1_000_000_000_000
  const hold = (pid: number) => writeFileSync(join(h, MAIN_SWITCH_FILE), JSON.stringify({ pid, at: now }))
  hold(process.pid)
  expect(mainSwitchPending(h, now + MAIN_SWITCH_MAX_AGE_MS)).toBe(true)
  expect(mainSwitchPending(h, now + MAIN_SWITCH_MAX_AGE_MS + 1)).toBe(false)
  hold(2_000_000_000) // no such process
  expect(mainSwitchPending(h, now)).toBe(false)
})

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
