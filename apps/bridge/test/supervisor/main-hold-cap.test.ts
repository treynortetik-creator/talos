// #371 item 3 (R2-17): the app rewrites its hold every 30 s, so the 15-minute cap must run from the hold's FIRST time, which the app now
// carries in a SEPARATE file (`run/main-sdk-switch-first`, epoch ms), so the switch file stays the bare word an older bridge reads. With no
// first-time file the file's mtime is the time, as before.

import { afterEach, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { heldForSwitch } from '../../src/main-inbound.ts'
import {
  APP_HOLD_WORD,
  MAIN_SWITCH_FILE,
  MAIN_SWITCH_FIRST_FILE,
  MAIN_SWITCH_MAX_AGE_MS,
  MAIN_SWITCH_TOLD_FILE,
  mainSwitchState,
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
const settle = () => new Promise<void>((r) => setImmediate(r))

it('a hold left by a supervisor that is gone, or not written again in time, no longer keeps messages from Main', () => {
  const h = home()
  const now = 1_000_000_000_000
  const hold = (pid: number) => writeFileSync(join(h, MAIN_SWITCH_FILE), JSON.stringify({ pid, at: now }))
  hold(process.pid)
  expect(mainSwitchState(h, now + MAIN_SWITCH_MAX_AGE_MS).pending).toBe(true)
  expect(mainSwitchState(h, now + MAIN_SWITCH_MAX_AGE_MS + 1).pending).toBe(false)
  hold(2_000_000_000) // no such process
  expect(mainSwitchState(h, now).pending).toBe(false)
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
  appWrites(h, t0 + 14 * MIN, t0)
  expect(heldForSwitch(ctx, true, true, t0 + 14 * MIN)).toBe(true)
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
