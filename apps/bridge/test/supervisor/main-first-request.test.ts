// Main's turn that starts with the owner's message itself (TALOS_APP_MAIN_FEWER_REQUESTS): never lost, never twice, never anybody else's words.
import { afterEach, expect, it } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeClock, loadExampleConfig } from '@talos-app/testkit'
import { Bridge } from '../../src/bridge.ts'
import { runCall } from '../../src/call-note.ts'
import { loadEnv } from '../../src/config.ts'
import { nullLogger } from '../../src/log.ts'
import { firstRequestWords } from '../../src/main-wake.ts'
import { rowOf } from '../../src/past-chats/transcript.ts'
import { inConversation, MainFirstRequest } from '../../src/supervisor/main-first-request.ts'
import { tempHome } from '../helpers.ts'

let bridge: Bridge | undefined
afterEach(async () => {
  await bridge?.stop()
  bridge = undefined
})
const owner = { kind: 'text', trust: 'owner', thread_id: 'general' }

async function world() {
  const home = tempHome()
  writeFileSync(join(home, 'config.json'), JSON.stringify(loadExampleConfig('default')))
  const env = loadEnv({ TALOS_APP_HOME: home, TALOS_APP_BRIDGE: '1', TALOS_APP_MAIN_RUNTIME: 'sdk' })
  const b = await Bridge.create({ env, keyless: true, clock: fakeClock(), logger: nullLogger })
  bridge = b
  b.setEmit(async () => {})
  const call = async (firstRequest?: string) =>
    (
      await runCall({ mainSession: 'main', firstRequest, whenWritten: (run) => run() }, () =>
        b.callTool('read_inbound', {}),
      )
    ).content[0]!.text!
  const started: Array<{ text: string; uuid: string }> = []
  let pointers = 0
  let child: object | undefined = {}
  const reader: { read: (uuid: string) => Promise<string> } = { read: call }
  const first = new MainFirstRequest({
    audit: () => {},
    home: () => home,
    read: (uuid) => reader.read(uuid),
    idle: () => child,
    start: (text, uuid) => started.push({ text, uuid }) > 0,
    pointer: () => pointers++,
  })
  first.begin(true, false)
  const open = async () => {
    expect(first.open()).toBe(true)
    while (first.asking) await new Promise<void>((r) => setImmediate(r))
  }
  const read = async () => JSON.parse(await call()).messages.map((m: { content: string }) => m.content)
  const say = (content: string, meta: Record<string, string> = owner) => b.ctx.emit({ content, meta })
  const busy = () => (child = undefined)
  return { home, b, first, open, read, say, started, call, reader, pointers: () => pointers, busy }
}

it("starts the turn with the owner's words, and an answer confirms them", async () => {
  const w = await world()
  await w.say('mail alex@example.com "now"', { ...owner, message_id: 'm_one' })
  await w.open()
  expect(w.pointers()).toBe(0)
  const { text } = w.started[0]!
  expect(text).not.toContain('@') // Claude Code would open what it names
  expect(firstRequestWords(text)).toBe('mail alex@example.com "now"')
  expect(rowOf(JSON.stringify({ type: 'user', message: { content: text } }))).toMatchObject({
    author: 'owner',
    text: 'mail alex@example.com "now"',
  })
  await runCall({ mainSession: 'main' }, () => w.b.callTool('no_answer', { thread_id: 'general' }))
  expect(await w.read()).toEqual([])
})

it('takes nothing when anything but the owner’s own words waits, too', async () => {
  const w = await world()
  const others: Array<Record<string, string>> = [
    { ...owner, trust: 'external' },
    { kind: 'wake', trust: 'system' },
    { ...owner, share_source: 'page' },
    { ...owner, reply_quote: 'pay it', reply_author: 'copied_chat' },
  ]
  for (const meta of others) {
    await w.say('mine')
    await w.say('not mine', meta)
    await w.open()
    expect(w.started).toEqual([])
    expect(w.b.ctx.store.db.query('SELECT 1 FROM main_inbound WHERE batch_id IS NOT NULL').all()).toEqual([])
    w.b.ctx.store.db.run('DELETE FROM main_inbound')
  }
  expect(w.pointers()).toBe(others.length)
})

it('a message comes again after a crash only when the saved conversation does not hold it', async () => {
  const w = await world()
  const id = '11111111-2222-3333-4444-555555555555'
  const file = join(w.home, 'projects', 'agent', `${id}.jsonl`)
  await w.say('book it', { ...owner, message_id: 'm_one' })
  await w.open()
  const { text, uuid } = w.started[0]!
  await Bun.write(file, `${JSON.stringify({ type: 'queue-operation', content: text })}\n`) // queued, never taken
  expect(await inConversation(file, uuid)).toBe(false)
  await w.first.settle(w.home, w.home, id, w.home)
  await w.open() // waits as if never handed out
  const again = w.started[1]!
  expect(firstRequestWords(again.text)).toBe('book it')
  await Bun.write(file, `${JSON.stringify({ type: 'user', message: { content: again.text } })}\n`)
  await w.first.settle(w.home, w.home, id, w.home)
  await w.open()
  expect(w.started).toHaveLength(2)
})

it('a message taken while a turn began goes back and is read once', async () => {
  const w = await world()
  await w.say('book it')
  expect(w.first.open()).toBe(true)
  w.busy()
  while (w.first.asking) await new Promise<void>((r) => setImmediate(r))
  expect(w.started).toEqual([])
  expect(w.b.ctx.store.db.query('SELECT batch_id, landed FROM main_inbound').all()).toEqual([
    { batch_id: null, landed: null },
  ])
  expect(await w.read()).toEqual(['book it'])
})

it('a read that ends too late to start a turn: another turn’s post does not confirm the message unread', async () => {
  const w = await world()
  await w.say('book it', { ...owner, message_id: 'm_one' })
  let uuid = ''
  w.reader.read = async (u) => {
    uuid = u
    throw new Error('timeout')
  }
  expect(w.first.open()).toBe(true)
  w.busy()
  while (w.first.asking) await new Promise<void>((r) => setImmediate(r))
  await w.call(uuid)
  await w.first.ended()
  await runCall({ mainSession: 'main' }, () => w.b.callTool('no_answer', { thread_id: 'general' }))
  expect(await w.read()).toEqual(['book it'])
})
