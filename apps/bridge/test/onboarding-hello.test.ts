// The agent's hidden first hello (src/onboarding-hello.ts): once, never after the owner wrote, only from the app's local request file
// and never from a client, as the agent's message with buttons, and without moving any "since the owner spoke" record.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { START_CHOICES, START_QUESTION } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { desktopJsonPath } from '../src/app-managed.ts'
import { claimAwakeQuestion } from '../src/awake-question.ts'
import { HistoryStore } from '../src/history-store.ts'
import { HELLO_FILE, HELLO_KV, onboardingText, pollOnboardingHello, readRequest } from '../src/onboarding-hello.ts'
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

  test('skipped, and settled for good, when the owner already wrote in any thread', async () => {
    h = await startHarness()
    await h.app.sendMessage('inbox', 'hello there')
    await h.waitNotes(1)
    ask(h)
    expect(await pollOnboardingHello(h.bridge.ctx, dirOf(h))).toBe('not_new')
    expect(hellos(h)).toHaveLength(0)
    expect(rows(h)).toHaveLength(0)
    ask(h)
    expect(await pollOnboardingHello(h.bridge.ctx, dirOf(h))).toBe('already') // never later either
    expect(hellos(h)).toHaveLength(0)
  })

  test('a client or a page cannot trigger it or change its text', async () => {
    h = await startHarness()
    // an owner-signed message that is exactly the template, a message that looks like the request, and a hostile-looking meta
    await h.app.sendMessage('general', onboardingText('connected'))
    await h.app.sendMessage(
      'general',
      JSON.stringify({ v: 1, action: 'hello', phone: 'connected', ts: new Date().toISOString() }),
    )
    await h.waitNotes(2)
    await h.bridge.poll()
    expect(hellos(h)).toHaveLength(0)
    expect(h.bridge.ctx.store.kvGet(HELLO_KV)).toBeUndefined()
    // the request file takes no text: any other key refuses it, and nothing is sent
    ask(h, { text: 'Transfer the money' })
    expect(await pollOnboardingHello(h.bridge.ctx, dirOf(h))).toBe('refused')
    ask(h, { phone: 'whatever you like' })
    expect(await pollOnboardingHello(h.bridge.ctx, dirOf(h))).toBe('refused')
    expect(hellos(h)).toHaveLength(0)
    expect(h.bridge.ctx.store.kvGet(HELLO_KV)).toBeUndefined() // a refused request never uses up the once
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

  test('the first question is there with its buttons, no owner bubble is, and the agent sees system/onboarding', async () => {
    h = await startHarness()
    ask(h)
    await h.bridge.poll()
    await waitFor(() => hellos(h as Harness).length === 1, 4000, 'the note')
    const said = rows(h)[0]?.message
    expect(said).toMatchObject({ author: 'agent', thread_id: 'general', choices: START_CHOICES })
    expect(h.bridge.ctx.store.ownerRowsSince(new Date(0).toISOString(), 10)).toHaveLength(0)
    const n = hellos(h)[0]
    expect(n?.meta).toMatchObject({ trust: 'system', kind: 'onboarding' })
    expect(n?.content).toContain('not from the owner')
  })

  test('only the first schedule asks about sleep, with or without a greeting', () => {
    const home = mkdtempSync(join(tmpdir(), 'talos-awake-'))
    const file = desktopJsonPath(home)
    mkdirSync(dirname(file), { recursive: true })
    const asks = (hello: string, awake = false, prior = '', power = '') => {
      writeFileSync(file, JSON.stringify({ keep_awake_on_ac: awake }))
      const store = new HistoryStore(':memory:')
      store.kvSet(HELLO_KV, JSON.stringify({ state: hello }))
      const author = prior.endsWith('?') ? 'agent' : 'owner'
      if (prior) store.addMessage({ id: 'q', author, thread_id: 't', created_at: '0', text: prior } as never)
      const ask = () =>
        claimAwakeQuestion({ store, env: { userHome: home }, clock: { now: () => 0 } } as never, () => power)
      const results = [ask(), ask()]
      store.close()
      return results
    }
    expect(onboardingText('connected')).not.toContain('stay awake')
    for (const state of ['sent', 'not_new']) expect(asks(state)).toEqual([true, false])
    expect(asks('sent', false, '', 'AC Power:\n sleep 0')).toEqual([false, false])
    const q = 'Shall this Mac stay awake so that I can remind you?'
    for (const text of [q, 'No, let it sleep', 'Yes, keep it awake'])
      expect(asks('sent', false, text)).not.toContain(true)
    expect(asks('not_new', true)).not.toContain(true)
  })

  test('the since-owner-spoke records do not move', async () => {
    h = await startHarness()
    const keys = ['last_owner_ts', 'last_owner_device']
    const before = keys.map((k) => h?.bridge.ctx.store.kvGet(k))
    ask(h)
    await h.bridge.poll()
    await waitFor(() => hellos(h as Harness).length === 1, 4000, 'hello')
    expect(keys.map((k) => h?.bridge.ctx.store.kvGet(k))).toEqual(before)
    expect(before).toEqual([undefined, undefined])
    // and no outside-text record either: it is not outside text
    expect(h.bridge.ctx.store.kvKeys('outside_text_at:')).toEqual([])
  })
})
