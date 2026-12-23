// The bridge's word that a thread session's own hook put an ask on a card (issue 1890): workers/<thread>/hook-card.json, which the Mac reads
// before it posts "could not put it on a card". Real live bridge, the relay's hook path and the question cards; no process is started.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { CardT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import type { HookRequest } from '../src/permission/relay-types.ts'
import { type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000))

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

async function start(folder = true) {
  h = await startHarness({
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      permission_relay: true,
      threads: [
        ...c.threads,
        {
          id: 'trip',
          name: 'Trip',
          kind: 'fixed',
          order: 5,
          notify: 'all',
          archived: false,
          created_at: '2026-10-28T00:00:00.000Z',
          session: 'dedicated',
        },
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  h.bridge.ctx.permission.setHookTimings({ graceMs: 20 })
  if (folder) mkdirSync(join(h.home, 'workers', 'trip'), { recursive: true })
  return h
}
const path = (x: Harness) => join(x.home, 'workers', 'trip', 'hook-card.json')
type Held = { v: number; thread_id: string; pid: number; holds: { kind: string; until: string }[] }
const read = (x: Harness) => JSON.parse(readFileSync(path(x), 'utf8')) as Held
/** How long the kind is still held for, in ms from now; 0 when it is not. */
const left = (x: Harness, kind: string) => {
  const u = read(x).holds.find((k) => k.kind === kind)?.until
  return u === undefined ? 0 : Math.max(0, Date.parse(u) - Date.now())
}
const cards = (x: Harness) =>
  x.relay.frames.flatMap((f) => (f.direction === 'from_bridge' && f.frame.type === 'card.create' ? [f.frame.card] : []))
const nthCard = async (x: Harness, n: number) => {
  await waitFor(() => cards(x).length >= n, t(4000), `card ${n}`)
  return cards(x)[n - 1] as CardT
}
const ask = (x: Harness, tool_name: string, tool_input: unknown, extra: Partial<HookRequest> = {}) => {
  const ac = new AbortController()
  const done = x.bridge.ctx.permission.onHookRequest({ thread: 'trip', tool_name, tool_input, ...extra }, ac.signal)
  return { ac, done }
}
const QUESTION = {
  questions: [
    { question: 'Which one?', header: 'Pick', multiSelect: false, options: [{ label: 'Red' }, { label: 'Blue' }] },
  ],
}

describe('hook-card.json', () => {
  test('the issue: an MCP ask’s card is open, so the file says so before the card is even sent; Allow leaves only a short hold', async () => {
    const x = await start()
    const a = ask(x, 'mcp__talos-app__read_inbound', {})
    const card = await nthCard(x, 1)
    expect(read(x)).toMatchObject({ v: 1, thread_id: 'trip', pid: process.pid, holds: [{ kind: 'other' }] })
    expect(left(x, 'other')).toBeGreaterThan(30 * 60_000)
    expect(statSync(path(x)).mode & 0o777).toBe(0o600)
    expect(readFileSync(path(x), 'utf8')).not.toContain('read_inbound') // the kind of ask only, never the call
    await x.app.resolveCard(card, 'primary', card.payload_hash)
    expect(await a.done).toMatchObject({ decision: 'allow' })
    // the prompt takes a moment to leave the pane: held for that, and no longer
    expect(left(x, 'other')).toBeGreaterThan(0)
    expect(left(x, 'other')).toBeLessThanOrEqual(10_000)
  })
  test('a hook that went away with no answer ends the hold too, so a prompt left on the pane gets its line', async () => {
    const x = await start()
    const a = ask(x, 'Bash', { command: 'ls' })
    await nthCard(x, 1)
    expect(left(x, 'bash')).toBeGreaterThan(30 * 60_000)
    a.ac.abort()
    expect(await a.done).toMatchObject({ decision: 'none' })
    expect(left(x, 'bash')).toBeLessThanOrEqual(10_000)
  })
  test('two cards of one kind: the hold lasts as long as either is open', async () => {
    const x = await start()
    const a = ask(x, 'Write', { file_path: '/home/alex/a.txt', content: 'a' })
    await nthCard(x, 1)
    const b = ask(x, 'Edit', { file_path: '/home/alex/b.txt', old_string: 'a', new_string: 'b' })
    await nthCard(x, 2)
    a.ac.abort()
    await a.done
    expect(read(x).holds).toHaveLength(1)
    expect(left(x, 'file')).toBeGreaterThan(30 * 60_000)
    b.ac.abort()
    await b.done
    expect(left(x, 'file')).toBeLessThanOrEqual(10_000)
  })
  test('the agent’s question on its hook’s cards is held as a question, and let go when it is over', async () => {
    const x = await start()
    const a = ask(x, 'AskUserQuestion', QUESTION)
    await nthCard(x, 1)
    expect(read(x).holds.map((k) => k.kind)).toEqual(['question'])
    expect(left(x, 'question')).toBeGreaterThan(60_000)
    a.ac.abort()
    await a.done
    expect(left(x, 'question')).toBeLessThanOrEqual(10_000)
  })
  test('no folder for the thread, or a link in its place: nothing is written there, and the card is made all the same', async () => {
    const x = await start(false)
    const a = ask(x, 'Bash', { command: 'ls' })
    await nthCard(x, 1)
    expect(existsSync(path(x))).toBe(false)
    mkdirSync(join(x.home, 'workers'), { recursive: true })
    mkdirSync(join(x.home, 'elsewhere'))
    symlinkSync(join(x.home, 'elsewhere'), join(x.home, 'workers', 'trip'))
    const b = ask(x, 'Bash', { command: 'pwd' })
    await nthCard(x, 2)
    expect(existsSync(join(x.home, 'elsewhere', 'hook-card.json'))).toBe(false)
    a.ac.abort()
    b.ac.abort()
    await Promise.all([a.done, b.done])
  })
})
