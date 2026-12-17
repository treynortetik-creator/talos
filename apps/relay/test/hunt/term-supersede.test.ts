// A bridge hello that replaces the connected bridge (the Mac redialled over a socket the relay had not seen die) must run
// the bridge-gone hooks: the terminal views bound to the old bridge end, and their places are freed.
import { TERM_SHELL_FEATURE, TERM_TYPE_FEATURE, TERM_VIEW_FEATURE } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { afterEach, expect, it, vi } from 'vitest'
import { frame, type Replay, startReplay, uid } from '../replay/replay-harness.ts'

vi.setConfig({ testTimeout: t(60_000) })
let rp: Replay | null = null
afterEach(async () => {
  await rp?.stop()
  rp = null
})
const ALL = [TERM_VIEW_FEATURE, TERM_TYPE_FEATURE, TERM_SHELL_FEATURE]
const sent = (r: Replay, name: string, from = 0) =>
  r.log.slice(from).flatMap((e) => (e.to === name && 'frame' in e ? [e.frame as Record<string, unknown>] : []))

async function openShell(r: Replay) {
  const bridge = await r.bridge('bridge', { features: ALL })
  const app = r.app('app')
  await r.hello(app)
  const id = uid('tm_')
  await r.appSend(app, await r.signed(frame('term.open', { term_id: id, tier: 'shell', cols: 100, rows: 30 })))
  await r.bridgeSend(
    bridge,
    frame('term.opened', { term_id: id, tier: 'shell', cols: 100, rows: 30, idle_s: 600, max_s: 3600 }),
  )
  return { app, id }
}

it('a replacing bridge hello ends the terminal views of the bridge it replaced', async () => {
  const r = await startReplay()
  rp = r
  const { id } = await openShell(r)
  expect(r.relay.runtime.hub.term.count()).toBe(1)
  const at = r.log.length
  await r.bridge('bridge2', { features: ALL })
  const closed = sent(r, 'app', at).filter((f) => f.type === 'term.closed')
  expect(closed.map((f) => f.term_id)).toEqual([id])
  expect(closed.map((f) => f.why)).toEqual(['mac_offline'])
  expect(r.relay.runtime.hub.term.count()).toBe(0)
})

it('after a replacing hello the owner can open a new shell', async () => {
  const r = await startReplay()
  rp = r
  const { app } = await openShell(r)
  await r.bridge('bridge2', { features: ALL })
  const at = r.log.length
  const next = uid('tm_')
  await r.appSend(app, await r.signed(frame('term.open', { term_id: next, tier: 'shell', cols: 100, rows: 30 })))
  expect(
    sent(r, 'app', at)
      .filter((f) => f.type === 'term.closed')
      .map((f) => f.why),
  ).toEqual([])
  expect(
    sent(r, 'bridge2', at)
      .filter((f) => f.type === 'term.open')
      .map((f) => f.term_id),
  ).toEqual([next])
})
