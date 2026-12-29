// The agent's hidden first hello (src/onboarding-hello.ts): once, never after the owner wrote, only from the app's local request file
// and never from a client, as the agent's message with buttons, and without moving any "since the owner spoke" record.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { START_QUESTION } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { HELLO_FILE, HELLO_KV, readRequest } from '../src/onboarding-hello.ts'
import { type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(15_000)) // a harness start (8 s) and one wait (4 s)

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const dirOf = (x: Harness) => join(x.home, 'onboarding')
const ask = (x: Harness, body: Record<string, unknown> = {}, mode = 0o600) => {
  mkdirSync(dirOf(x), { recursive: true })
  const f = join(dirOf(x), HELLO_FILE)
  const data = { v: 1, action: 'hello', phone: 'connected', ts: new Date().toISOString(), ...body }
  writeFileSync(f, JSON.stringify(data), { mode })
  chmodSync(f, mode)
  return f
}
const hellos = (x: Harness) => x.notes.filter((n) => n.meta.kind === 'onboarding')
const rows = (x: Harness) =>
  x.relay.frames
    .filter((r) => r.direction === 'from_bridge' && r.raw.type === 'reply')
    .map((r) => r.raw as { message: { text: string; author: string; thread_id: string; choices?: string[] } })
    .filter((m) => m.message.text === START_QUESTION)

describe('the setup hello', () => {
  test('exactly once: a second request, and two polls at once, add nothing', async () => {
    h = await startHarness()
    ask(h)
    const both = await Promise.all([h.bridge.poll(), h.bridge.poll()])
    void both
    await waitFor(() => hellos(h as Harness).length >= 1, 4000, 'the hello')
    ask(h)
    await h.bridge.poll()
    ask(h, { phone: 'not_connected' })
    await h.bridge.poll()
    expect(hellos(h)).toHaveLength(1)
    expect(rows(h)).toHaveLength(1)
    expect(JSON.parse(h.bridge.ctx.store.kvGet(HELLO_KV) ?? '{}').state).toBe('sent')
    expect(existsSync(join(dirOf(h), HELLO_FILE))).toBe(false) // read once
  })

  test('the request file is trusted only for what it is', () => {
    h = undefined
    const home = join(process.env.TMPDIR ?? '/tmp', `talos-onb-${Date.now()}`)
    mkdirSync(home, { recursive: true })
    const now = Date.now()
    const good = join(home, 'good.json')
    const w = (p: string, o: Record<string, unknown>, mode = 0o600) => {
      writeFileSync(p, JSON.stringify(o), { mode })
      chmodSync(p, mode)
    }
    const body = { v: 1, action: 'hello', phone: 'connected', ts: new Date(now).toISOString() }
    w(good, body)
    expect(readRequest(good, now).ok).toBe(true)
    // a link, another user's file, a file others can write, an old or future time, a big one, the wrong version
    const link = join(home, 'link.json')
    symlinkSync(good, link)
    expect(readRequest(link, now).ok).toBe(false)
    expect(readRequest(good, now, (process.getuid?.() ?? 0) + 1).ok).toBe(false)
    const open = join(home, 'open.json')
    w(open, body, 0o666)
    expect(readRequest(open, now).ok).toBe(false)
    const old = join(home, 'old.json')
    w(old, { ...body, ts: new Date(now - 11 * 60_000).toISOString() })
    expect(readRequest(old, now)).toEqual({ ok: false, why: 'stale' })
    const future = join(home, 'future.json')
    w(future, { ...body, ts: new Date(now + 5 * 60_000).toISOString() })
    expect(readRequest(future, now)).toEqual({ ok: false, why: 'from the future' })
    const big = join(home, 'big.json')
    w(big, { ...body, pad: 'x'.repeat(2000) })
    expect(readRequest(big, now).ok).toBe(false)
    const v2 = join(home, 'v2.json')
    w(v2, { ...body, v: 2 })
    expect(readRequest(v2, now).ok).toBe(false)
  })
})
