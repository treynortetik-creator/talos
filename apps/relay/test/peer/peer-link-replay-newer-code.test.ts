// A spent link code tried again is reported to the Mac even after the owner minted a newer code (#1601).
import { parsePeerLinkCode, peerInboxUrl } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { afterEach, expect, it, vi } from 'vitest'
import { type PeerWorld, peerWorld } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) })
let w: PeerWorld | null = null
afterEach(async () => {
  await w?.r.stop()
  w = null
})
const back = {
  url: peerInboxUrl('https://b.example.com', 'cn_BBBBBBBBBBBBBBBBBBBBBB'),
  secret: `whsec_${Buffer.alloc(32, 9).toString('base64')}`,
}
const redeem = (x: PeerWorld, body: unknown) =>
  fetch(`${x.r.httpBase}/peer-link/redeem`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
const mintCode = async (x: PeerWorld) => {
  const res = await x.mac('POST', '/bridge/peers/work/link', {})
  const p = parsePeerLinkCode(((await res.json()) as { code: string }).code)
  if (!p.ok) throw new Error('bad code')
  return p.value
}

it('a second use of a spent code is reported to the Mac even after a newer code was minted', async () => {
  w = await peerWorld()
  const x = w
  await x.create('work')
  const first = await mintCode(x)
  expect((await redeem(x, { conn_id: first.conn_id, token: first.token, back })).status).toBe(200)
  expect(await (await x.mac('GET', '/bridge/peers/work/link')).json()).toMatchObject({ state: 'redeemed' })
  await mintCode(x)
  expect((await redeem(x, { conn_id: first.conn_id, token: first.token, back })).status).toBe(404)
  expect(await (await x.mac('GET', '/bridge/peers/work/link')).json()).toMatchObject({ state: 'open', replayed: true })
})
