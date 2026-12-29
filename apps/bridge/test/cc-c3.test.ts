import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { MODEL_SWITCH_TIMEOUT_MS, type ModControlT, newUlid } from '@talos-app/protocol'
import { FakeMod, fakeClock, t, waitFor } from '@talos-app/testkit'
import { startHarness } from './helpers.ts'
import { signingLink } from './mod-sign.ts'

type H = Awaited<ReturnType<typeof startHarness>>
let h: H | undefined
setDefaultTimeout(t(15_000)) // above the sum of a test's waits
afterEach(async () => {
  await h?.stop()
  h = undefined
})

/** A mod that has said hello and synced once, so the bridge holds a live state and inventory. */
async function liveMod(
  harness: H,
  opts: ConstructorParameters<typeof FakeMod>[0] extends infer O ? Partial<O> : never = {},
) {
  const clock = fakeClock()
  const mod = new FakeMod({ clock, ...opts })
  const link = signingLink(harness.bridge.ctx.mod, () => Date.now())
  const file = () => readFileSync(harness.bridge.ctx.paths.modKey, 'utf8').trim()
  expect(link.hello(file())).toEqual({ ok: true })
  const sync = () => {
    const r = link.sync(mod.syncRequest(file()))
    if (!r.ok) throw new Error(r.message)
    return r.response.controls
  }
  sync()
  return { mod, sync, clock }
}

/** Syncs as the mod would until the bridge hands it a control. */
async function nextControls(sync: () => ModControlT[], what: string): Promise<ModControlT[]> {
  let out: ModControlT[] = []
  await waitFor(
    () => {
      out = sync()
      return out.length > 0
    },
    4000,
    what,
  )
  return out
}

const resultFor = (harness: H, id: string) =>
  harness.app.expectFrame('session.control.result', (f) => f.control_id === id, { answerTo: id, timeoutMs: 4000 })

describe('session.control through the real bridge', () => {
  test('stop for a turn that is no longer the running one is turn_mismatch and never reaches the mod', async () => {
    h = await startHarness()
    const { mod, sync } = await liveMod(h)
    mod.engine.startTurn('turn_2')
    sync()
    const f = await h.app.sendSessionControl('general', { action: 'stop', turn_id: 'turn_1' })
    expect(await resultFor(h, f.control_id as string)).toMatchObject({ ok: false, code: 'turn_mismatch' })
    expect(sync()).toEqual([])
  })

  test('a control older than 2 minutes is control_stale', async () => {
    h = await startHarness()
    await liveMod(h)
    const f = await h.app.sendSessionControl('general', {
      action: 'compact',
      ts: new Date(Date.now() - 3 * 60_000).toISOString(),
    })
    expect(await resultFor(h, f.control_id as string)).toMatchObject({ ok: false, code: 'control_stale' })
  })

  test('a model outside the configured list is model_not_allowed; one inside carries a one-shot ticket to the mod', async () => {
    h = await startHarness()
    const { sync } = await liveMod(h)
    const bad = await h.app.sendSessionControl('general', {
      action: 'command',
      command: 'model',
      source: 'builtin',
      args: 'opus-evil',
    })
    expect(await resultFor(h, bad.control_id as string)).toMatchObject({ ok: false })
    const ok = await h.app.sendSessionControl('general', {
      action: 'command',
      command: 'model',
      source: 'builtin',
      args: 'sonnet',
    })
    const controls = await nextControls(sync, 'model control delivered')
    const c = controls[0] as ModControlT
    expect(c).toMatchObject({
      control_id: ok.control_id,
      action: 'command',
      command: 'model',
      source: 'builtin',
      args: 'sonnet',
    })
    const ticket = c.model_ticket
    expect(ticket?.to_model).toBe('sonnet')
    expect(Date.parse(ticket?.expires_at ?? '') - Date.now()).toBeLessThanOrEqual(MODEL_SWITCH_TIMEOUT_MS)
  })

  test('commands outside the allowlist are refused', async () => {
    h = await startHarness()
    await liveMod(h)
    const a = await h.app.sendSessionControl('general', {
      action: 'command',
      command: 'permissions',
      source: 'builtin',
    })
    expect(await resultFor(h, a.control_id as string)).toMatchObject({ ok: false, code: 'command_not_allowed' })
  })

  test("the mod's result is recorded before the frame is consumed, and a replay re-sends it without a second run", async () => {
    h = await startHarness()
    const { mod, sync } = await liveMod(h)
    const f = await h.app.sendSessionControl('general', { action: 'compact' })
    const controls = await nextControls(sync, 'compact delivered')
    await mod.execute(controls[0] as ModControlT)
    sync() // the result travels on the next sync
    expect((await resultFor(h, f.control_id as string)).ok).toBe(true)
    // the relay replays the frame after a restart: same control, stored result back, nothing queued for the mod
    h.bridge.ctx.session.onControl({ ...(f as Record<string, unknown>), id: newUlid() } as never, () => {})
    expect(sync()).toEqual([])
    const sent = () =>
      h?.relay.frames.filter((r) => r.direction === 'from_bridge' && r.raw.control_id === f.control_id).length
    await waitFor(() => sent() === 2, 4000, 'the result sent again')
  })
})
