// The missed-turn resend is only for a response that really went missing. When the owner pressed Stop in the app (a `session.control`
// stop the mod answered "Stopped."), the turn ended because they ended it: no re-delivery, whatever the transcript's tail looks like.
// Real bridge, owner-signed control, ModLink and FakeMod; the request file is written as the Mac writes it.

import { afterEach, expect, test } from 'bun:test'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ModControlT } from '@talos-app/protocol'
import { FakeMod, fakeClock, sleep, waitFor } from '@talos-app/testkit'
import { nullLogger } from '../src/log.ts'
import { STALL_BLANK_MIN_MS } from '../src/main-resend.ts'
import { type Harness, startHarness } from './helpers.ts'
import { signingLink } from './mod-sign.ts'

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

async function liveMod(x: Harness) {
  const mod = new FakeMod({ clock: fakeClock() })
  const link = signingLink(x.bridge.ctx.mod, () => Date.now())
  expect(statSync(x.bridge.ctx.paths.modKey).mode & 0o777).toBe(0o600)
  const file = () => readFileSync(x.bridge.ctx.paths.modKey, 'utf8').trim()
  expect(link.hello(file())).toEqual({ ok: true })
  const sync = () => {
    const r = link.sync(mod.syncRequest(file()))
    if (!r.ok) throw new Error(r.message)
    return r.response.controls
  }
  sync()
  return { mod, sync }
}

/** The owner presses Stop on `turn`: the control reaches the mod, which stops it. Resolves with the result frame. */
async function stop(x: Harness, m: Awaited<ReturnType<typeof liveMod>>, turn: string) {
  m.mod.engine.startTurn(turn)
  m.sync()
  const f = await x.app.sendSessionControl('general', { action: 'stop', turn_id: turn })
  let controls: ModControlT[] = []
  await waitFor(
    () => {
      controls = m.sync()
      return controls.length > 0
    },
    4000,
    'stop delivered',
  )
  await m.mod.execute(controls[0] as ModControlT)
  m.sync()
  return x.app.expectFrame('session.control.result', (r) => r.control_id === f.control_id, {
    answerTo: f,
    timeoutMs: 4000,
  })
}

const request = (x: Harness, body: unknown) => writeFileSync(join(x.home, 'main-resend.json'), JSON.stringify(body))
const answer = (x: Harness) => JSON.parse(readFileSync(join(x.home, 'main-resend-result.json'), 'utf8'))
const look = (x: Harness, ms: number) =>
  x.bridge.ctx.seen.resendToMain(
    { paths: x.bridge.ctx.paths, log: nullLogger, clock: { now: () => Date.now() + ms } as never },
    async (n) => {
      x.notes.push(n)
    },
  )

test('delivery, then a Stop the mod carried out, then 90 s: the missed-turn request is refused as stopped, nothing is re-delivered', async () => {
  h = await startHarness()
  const m = await liveMod(h)
  await h.app.sendMessage('general', 'are you there')
  await h.waitNotes(1)
  const at = h.bridge.ctx.seen.oldestUnseenAt()
  await sleep(5)
  expect(await stop(h, m, 'turn_1')).toMatchObject({ ok: true })
  request(h, { v: 1, unseen_at: at, missed: true })
  expect(await look(h, STALL_BLANK_MIN_MS + 1000)).toBe(0)
  expect(answer(h)).toMatchObject({ outcome: 'failed', why: 'stopped', delivered: 0 })
  expect(h.notes.filter((n) => n.meta.kind === 'text')).toHaveLength(1)
  expect(existsSync(join(h.home, 'main-resend.json'))).toBe(false)
})

test('a Stop for an EARLIER turn does not suppress a later genuine miss', async () => {
  h = await startHarness()
  const m = await liveMod(h)
  expect(await stop(h, m, 'turn_1')).toMatchObject({ ok: true })
  await sleep(20)
  await h.app.sendMessage('general', 'a later message')
  await h.waitNotes(1)
  const at = h.bridge.ctx.seen.oldestUnseenAt()
  request(h, { v: 1, unseen_at: at, missed: true })
  expect(await look(h, STALL_BLANK_MIN_MS)).toBe(1)
  expect(answer(h)).toMatchObject({ outcome: 'sent' })
})
