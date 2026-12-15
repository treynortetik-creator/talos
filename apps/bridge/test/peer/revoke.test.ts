// A revoke is the relay's own 404 `not_found`; anything else with that status is a platform page and is retried. A revoke is
// remembered: peer_send refuses until `peer add` links it again.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { newPeerMessageId } from '@talos-app/protocol'
import { t, waitFor } from '@talos-app/testkit'
import { runCli } from '../../src/cli.ts'
import { FAKE_SECRET, type Install, install, linkBoth, rowsOf, text } from './helpers.ts'

// two installs start (the harness's own waits) before a test's own waits begin
setDefaultTimeout(t(30_000))

let a: Install | undefined
let b: Install | undefined
afterEach(async () => {
  await a?.stop()
  await b?.stop()
  a = b = undefined
})
async function pair() {
  a = await install({ to: () => b })
  b = await install({ to: () => a })
  await linkBoth(a, b)
  return { a, b }
}
const send = (h: Install, args: Record<string, unknown> = {}) =>
  h.bridge.callTool('peer_send', { peer: 'work', text: 'hi', label: 'TASK', ...args })

describe('what counts as a revoke', () => {
  for (const [status, body] of [
    [404, '<html>Not Found</html>'],
    [404, '{"error":"other"}'],
    [410, '{"error":"not_found"}'],
    [410, ''],
  ] as const)
    test(`${status} with ${body || 'no body'} is retried like a 5xx`, async () => {
      const { a } = await pair()
      a.override = { status, body }
      await send(a)
      await waitFor(() => a.calls.length === 1 && a.clock.pending > 0, 4000, 'first try, retry armed')
      a.clock.advance(20_000)
      await waitFor(() => a.calls.length === 2, 4000, 'retried')
      expect(rowsOf(a).some((t) => t.includes('no longer accepts'))).toBe(false)
    })

  test('revoking the first due message also stops the next queued message', async () => {
    const { a } = await pair()
    const service = a.bridge.ctx.peers!
    const ids = [newPeerMessageId(), newPeerMessageId()]
    for (const id of ids)
      service.ledger.queue(
        { id, peer: 'work', dir: 'out', label: null, chain: 0, in_reply_to: null, at: a.clock.now() },
        '{}',
      )
    a.override = { status: 404, body: '{"error":"not_found"}' }
    await service.drain()
    expect(ids.map((id) => service.ledger.outbox(id)?.state)).toEqual(['revoked', 'revoked'])
    expect(a.calls).toHaveLength(1)
    expect(rowsOf(a).filter((row) => row.includes('no longer accepts'))).toHaveLength(1)
  })

  test('a 408 is retried', async () => {
    const { a } = await pair()
    a.override = { status: 408 }
    await send(a)
    await waitFor(() => a.calls.length === 1 && a.clock.pending > 0, 4000, 'first, retry armed')
    a.clock.advance(20_000)
    await waitFor(() => a.calls.length === 2, 4000, 'retried')
    expect(rowsOf(a).some((t) => t.includes('refused'))).toBe(false)
  })

  test("the relay's own 404 not_found revokes: remembered, peer_send refuses, `peer add` clears it", async () => {
    const { a, b } = await pair()
    b.relay.peers.remove('home')
    await send(a)
    await waitFor(() => rowsOf(a).some((t) => t.includes('work no longer accepts messages')), 4000, 'the row')
    const r = await send(a)
    expect(r.isError).toBe(true)
    expect(text(r)).toContain('work no longer accepts messages; run talos-app peer add again once it is linked')
    expect(a.calls).toHaveLength(1)
    // the owner links it again from the terminal
    const out: string[] = []
    const code = await runCli(
      ['peer', 'add', 'work', '--url', 'https://work-inbox.example.com/hook/peer/cn_abcdefghijklmnopqrstuv'],
      {
        isTerminal: true,
        out: (l) => out.push(l),
        err: (l) => out.push(l),
        prompt: async () => '',
        readSecret: async () => FAKE_SECRET,
        sleep: async () => {},
        now: () => Date.now(),
      },
      { TALOS_APP_HOME: a.home, TALOS_APP_RELAY_URL: a.relay.httpUrl },
      { peer: { secrets: a.secrets } },
    )
    expect(code, out.join('\n')).toBe(0)
    const again = await send(a)
    expect(text(again)).not.toContain('no longer accepts')
  })
})

test('a late not_found for the old address leaves the replacement link usable', async () => {
  const { PeerService } = await import('../../src/peer/service.ts')
  const { a } = await pair()
  const ctx = a.bridge.ctx
  ctx.peers!.stop()
  const old = ctx.config.config.peers.find((p) => p.name === 'work')!.url
  const next = old + '?replacement=1'
  const service = new PeerService(ctx, {
    secrets: a.secrets,
    clock: a.clock,
    fetch: async () => {
      ctx.config.update((c) => ({ ...c, peers: c.peers.map((p) => (p.name === 'work' ? { ...p, url: next } : p)) }))
      return Response.json({ error: 'not_found' }, { status: 404 })
    },
  })
  try {
    const id = newPeerMessageId()
    service.ledger.queue(
      { id, peer: 'work', dir: 'out', label: null, chain: 0, in_reply_to: null, at: a.clock.now() },
      '{}',
      old,
    )
    await service.drain()
    expect(service.ledger.outbox(id)?.state).toBe('revoked')
    expect((await service.send({ peer: 'work', text: 'hello again' })).ok).toBe(true)
  } finally {
    service.stop()
  }
})

test('the owner learns that a queued message did not reach the old address', async () => {
  a = await install({
    to: (old) => {
      a!.bridge.ctx.config.update((c) => ({
        ...c,
        peers: c.peers.map((p) => (p.name === 'work' ? { ...p, url: old + '?replacement=1' } : p)),
      }))
      return b
    },
  })
  b = await install({ to: () => a })
  await linkBoth(a, b)
  b.relay.peers.remove('home')
  const sender = a
  const service = sender.bridge.ctx.peers!
  service.stop()
  expect(text(await send(sender))).toContain('queued')
  service.start()
  await service.drain()
  expect(sender.calls.map((call) => call.status)).toEqual([404])
  expect(rowsOf(sender).filter((line) => line.includes('was not delivered'))).toEqual([
    expect.stringContaining('Send it again'),
  ])
})

test('removing and readding a peer leaves the old message cancelled', async () => {
  const { a, b } = await pair()
  a.override = { status: 503 }
  const sent = text(await send(a))
  const id = /msg_[0-9A-Z]{26}/.exec(sent)![0]
  const svc = a.bridge.ctx.peers!
  await waitFor(() => svc.ledger.outbox(id)?.attempts === 1, t(4000), 'retry scheduled')
  const url = a.bridge.ctx.config.config.peers.find((p) => p.name === 'work')!.url
  const key = b.relay.peers.rows.find((p) => p.name === 'home')!.secrets[0]!
  const cli = (args: string[]) =>
    runCli(
      ['peer', ...args],
      {
        isTerminal: true,
        out() {},
        err() {},
        prompt: async () => '',
        readSecret: async () => key,
        sleep: async () => {},
        now: Date.now,
      },
      { TALOS_APP_HOME: a.home, TALOS_APP_RELAY_URL: a.relay.httpUrl },
      { peer: { secrets: a.secrets } },
    )
  expect(await cli(['remove', 'work'])).toBe(0)
  expect(await cli(['add', 'work', '--url', url])).toBe(0)
  a.override = null
  a.clock.set(a.clock.now() + 20_000)
  await svc.drain()
  expect(svc.ledger.outbox(id)?.state).not.toBe('sent')
})

test('peer remove says how many queued messages it cancelled, and the owner is told once', async () => {
  const { a, b } = await pair()
  a.override = { status: 503 }
  await send(a)
  await send(a, { text: 'second' })
  const svc = a.bridge.ctx.peers!
  await waitFor(() => svc.ledger.pendingFor('work').length === 2, t(4000), 'both queued')
  const key = b.relay.peers.rows.find((p) => p.name === 'home')!.secrets[0]!
  const out: string[] = []
  const code = await runCli(
    ['peer', 'remove', 'work'],
    {
      isTerminal: true,
      out: (l) => out.push(l),
      err() {},
      prompt: async () => '',
      readSecret: async () => key,
      sleep: async () => {},
      now: Date.now,
    },
    { TALOS_APP_HOME: a.home, TALOS_APP_RELAY_URL: a.relay.httpUrl },
    { peer: { secrets: a.secrets } },
  )
  expect(code).toBe(0)
  expect(out.join('\n')).toContain('2 queued messages to it were cancelled')
  await a.bridge.poll()
  await a.bridge.poll()
  const told = rowsOf(a).filter((l) => l.includes('were not sent: work was removed'))
  expect(told).toEqual(['2 messages to work were not sent: work was removed.'])
})
