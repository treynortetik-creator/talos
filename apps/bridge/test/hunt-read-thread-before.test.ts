// read_thread pages back with `before=<oldest id of the page>`, as its own "(more: call again with before=...)" line says.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import type { MessageT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { readThread } from '../src/tools/threads.ts'
import { type Harness, startHarness } from './helpers.ts'

setDefaultTimeout(t(60_000))
let h: Harness
afterEach(async () => h?.stop())

let n = 0
function row(text: string, author: 'owner' | 'agent', seq?: number, kind: 'text' | 'card' = 'text') {
  n++
  const m = {
    id: `m_01KAAAAAAAAAAAAAAAAAAAA${String(n).padStart(3, '0')}`,
    thread_id: 'general',
    author,
    kind,
    text,
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: new Date(Date.UTC(2026, 11, 1) + n * 60_000).toISOString(),
    ...(seq !== undefined ? { seq } : {}),
  } as MessageT
  h.bridge.ctx.store.addMessage(m)
  return m
}

test('read_thread paging back with `before` reaches every older message', async () => {
  h = await startHarness()
  row('Owner: what is on my plate today?', 'owner', 101)
  row('Agent: three things, cards follow.', 'agent', 102)
  row('Card: send the invoice', 'agent', undefined, 'card') // card rows never get a relay seq
  row('Card: book the dentist', 'agent', undefined, 'card')
  row('Card: renew the domain', 'agent', undefined, 'card')
  row('Owner: thanks', 'owner', 103)
  const read = async (before?: string) => {
    const r = await h.bridge.callTool('read_thread', { thread_id: 'general', limit: 3, ...(before ? { before } : {}) })
    return r.content[0]?.text ?? ''
  }
  const seen: string[] = []
  let text = await read()
  for (let i = 0; i < 10; i++) {
    seen.push(text)
    const more = /\(more: call again with before=(m_[0-9A-Z]{26})\)/.exec(text)?.[1]
    if (!more) break
    text = await read(more)
  }
  const all = seen.join('\n')
  for (const want of 'on my plate|three things|the invoice|the dentist|the domain|thanks'.split('|'))
    expect({ want, found: all.includes(want), pages: seen }).toEqual({ want, found: true, pages: seen })
})

test('a project reads what came since it became one; the rest only with `older`, which asks the owner', async () => {
  const messages = ['01', '03'].map((d) => ({ id: d, author: 'agent', text: `day ${d}`, created_at: `2030-01-${d}` }))
  const thread = { id: 'site', session_opts: { project: true, project_since: '2030-01-02' } }
  const config = { config: { threads: [thread], default_thread: 'general' }, thread: () => thread }
  const store = { page: () => ({ messages }), kvGet() {}, getMessage: () => ({ ...messages[0], thread_id: 'site' }) }
  const rest = { store, seen: { take: () => [] }, worker: { thread: 'site' }, refresh() {} }
  const read = async (more: object) =>
    (await readThread.handler({ config, ...rest } as never, { thread_id: 'site', ...more })).content[0]?.text
  const calls = [await read({}), await read({ message: '01' }), await read({ older: true })]
  expect(calls.map((x) => x?.match(/day 0\d/g)?.join())).toEqual(['day 03', undefined, 'day 01,day 03'])
})
