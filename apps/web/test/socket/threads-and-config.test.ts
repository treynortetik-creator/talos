// @vitest-environment node

import { createDeviceKey, newId, resolveThreadsPatch, signOwnerFrame, Thread, type ThreadT } from '@talos-app/protocol'
import { buildCard, mkFrame, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ready from '../../../../packages/protocol/fixtures/frames/ready.json'
import { filtersFor, searchCached } from '../../src/features/search/logic.ts'
import { normalizeMaterial } from '../../src/features/share/material.ts'
import { wireThreads } from '../../src/features/threads/manage/useThreadPatch.ts'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { UPDATE_NOTE } from '../../src/lib/unknownFrames.ts'
import { type FakeWs, resetFakeSockets, FakeWs as Ws } from '../helpers/fake-ws.ts'
import { scriptedSockets } from '../helpers/scripted-socket.ts'
import { type Run, readyFrame, START_ISO, srv, startRun, uid } from '../replay/replay-harness.ts'

describe('saving settings', () => {
  let rig: ReturnType<typeof scriptedSockets>
  let client: SocketClient
  beforeEach(async () => {
    rig = scriptedSockets({ agent_config: ready.agent_config, threads: ready.agent_config.threads })
    client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: 'ws://scripted.invalid/ws',
      WebSocketImpl: rig.Impl,
      isOnline: () => true,
    })
    await client.ensureDevice()
    await client.start({ pinned: true })
    await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
  })
  afterEach(() => client.close())
  /** Sends a patch and returns how it ends, with the id of the patch frame the relay saw and the config it was based on. */
  async function patch() {
    const seen = rig.sent('config.patch').length
    const outcome = client.patchConfig({ timezone: 'Europe/Paris' }).then(
      () => 'saved',
      (e: { code?: string }) => `refused:${e.code}`,
    )
    await waitFor(() => rig.sent('config.patch').length > seen, 2000, 'patch')
    const frames = rig.sent('config.patch')
    const id = frames.at(-1)?.id as string
    // The relay acknowledges receipt before the Mac accepts or refuses the edit.
    rig.push(mkFrame('ack', { ref: id }))
    const cfg = client.store.getState().config
    if (!cfg) throw new Error('no config')
    return { outcome, id, cfg }
  }

  const sync = (cfg: { rev: number }, extra: Record<string, unknown> = {}) =>
    rig.push(mkFrame('config.sync', { config: { ...cfg, rev: cfg.rev + 1 }, rev: cfg.rev + 1, ...extra }))
  const refuse = (ref: string, code: string) => rig.push(mkFrame('error', { ref, code, message: 'refused' }))

  /** One save the bridge answers by naming it: from then on this bridge is known to say so. */
  async function bridgeAnswersByName() {
    const first = await patch()
    sync(first.cfg, { applied: first.id })
    expect(await first.outcome).toBe('saved')
  }

  it('a config.patch the bridge refuses with config_conflict is not reported as saved', async () => {
    await bridgeAnswersByName()
    const { outcome, id, cfg } = await patch()
    // a sync with no `applied` (an agent card applied, a poll, or the conflict path), then the bridge's refusal of this save
    sync(cfg)
    refuse(id, 'config_conflict')
    expect(await outcome).toBe('refused:config_conflict')
  })

  it('the save settles on its own applied sync, whatever syncs came before it', async () => {
    await bridgeAnswersByName()
    const { outcome, id, cfg } = await patch()
    sync(cfg)
    sync({ ...cfg, rev: cfg.rev + 1 }, { applied: id })
    expect(await outcome).toBe('saved')
  })
})

// The app drops a deleted thread's unread when the Mac's config says it is deleted, live and on the next connect, so the app
// icon's number (badgeCount over the store) never counts messages no screen can clear.
describe('deleted thread unread', () => {
  let client: SocketClient
  let ws: FakeWs
  const AT = '2026-10-31T12:00:00.000Z'
  const st = () => client.store.getState()
  const cfg = ready.agent_config
  const old = { ...cfg.threads[0], id: 'old', name: 'Old', archived: true }
  let rev = cfg.rev
  const configFrame = (threads: unknown[], deleted_threads: string[]) => {
    rev++
    return { config: { ...cfg, threads, deleted_threads, rev }, rev }
  }
  let seq = 9000
  const reply = (thread_id: string) => {
    seq++
    ws.deliver('reply', {
      message: {
        id: newId('m'),
        thread_id,
        author: 'agent',
        kind: 'text',
        text: 'words',
        format: 'markdown',
        attachments: [],
        via: 'app',
        created_at: AT,
      },
      relay: { seq, received_at: AT },
    })
  }
  const readyWith = (over: Record<string, unknown>) =>
    ws.onmessage?.({ data: JSON.stringify({ ...ready, unread: {}, open_cards: [], ...over }) })

  beforeEach(async () => {
    resetFakeSockets()
    client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: 'ws://relay.test/ws',
      WebSocketImpl: Ws as unknown as typeof WebSocket,
      isOnline: () => true,
    })
    await client.ensureDevice()
    await client.start({ pinned: true })
    ws = Ws.all.at(-1) as FakeWs
    ws.open()
    readyWith({})
  })
  afterEach(() => client.close())

  it('a deleted thread`s messages, cards, Inbox items and drafts leave this device, live or after it was off during the delete', async () => {
    const found = () => {
      const all = filtersFor({ threadId: '', from: 'any', hasFile: false, range: 'any' }, 0)
      return searchCached(st().messages, 'words', all, 'newest').map((h) => h.thread_id)
    }
    const archived = { ...old, id: 'archived', name: 'Archived' }
    ws.deliver('config.sync', configFrame([...cfg.threads, old, archived], []))
    for (const id of ['old', 'general', 'archived']) reply(id)
    expect(found().sort()).toEqual(['archived', 'general', 'old'])
    const saved = st().messages
    const gone = configFrame([...cfg.threads, archived], ['old'])
    ws.deliver('config.sync', gone)
    reply('old')
    expect(found().sort()).toEqual(['archived', 'general'])

    // a device that was off holds the old copy, and hears of the delete from `ready`
    client.close()
    const storage = createMemoryStorage()
    const cards = ['old', 'general'].map((thread_id) => ({ id: thread_id, thread_id, state: 'done' }))
    const inbox = ['old', 'general'].map((thread) => ({ id: thread, thread, state: 'read' }))
    const threads = [...cfg.threads, old, archived]
    await storage.put('cache', 'snapshot', { messages: saved, threads, config: cfg, cards, inbox })
    for (const key of ['old', 'aside:old', 'general']) await storage.put('drafts', key, key)
    client = createSocketClient({
      storage,
      wsUrl: 'ws://relay.test/ws',
      WebSocketImpl: Ws as unknown as typeof WebSocket,
      isOnline: () => true,
    })
    await client.ensureDevice()
    await client.start({ pinned: true })
    expect(found()).toContain('old')
    ws = Ws.all.at(-1) as FakeWs
    ws.open()
    readyWith({ agent_config: gone.config, threads: gone.config.threads })
    expect(found().sort()).toEqual(['archived', 'general'])
    expect([...st().cards, ...st().inbox].map((x) => x.id)).toEqual(['general', 'general'])
    await storage.put('drafts', 'old', 'a box that closes late')
    expect(await storage.all('drafts')).toEqual(['general'])
    await vi.waitFor(async () => {
      const snap = await storage.get<{ messages: object }>('cache', 'snapshot')
      expect(Object.keys(snap?.messages ?? {}).sort()).toEqual(['archived', 'general'])
    })
  })
})

// Audit O4: a thread patch carries only what the owner changed. The app reads a value it does not understand as a
// fallback (`idle_park_min` past this build's range reads as the default, a `session_opts` it cannot read as
// `{ mcp_allow: [] }`); echoing that back on a rename or reorder overwrote the Mac's real setting, because the Mac's merge
// (resolveThreadsPatch) only keeps keys the app leaves out.
describe('wire changed only', () => {
  const at = '2026-11-01T10:00:00.000Z'
  // what a newer Mac stores and sends
  const macThreads = [
    {
      id: 'inbox',
      name: 'Inbox',
      kind: 'system',
      order: 0,
      notify: 'all',
      archived: false,
      created_at: at,
    },
    {
      id: 'work',
      name: 'Work',
      kind: 'fixed',
      order: 1,
      notify: 'all',
      archived: false,
      created_at: at,
      session: 'dedicated',
      session_opts: { mcp_allow: ['github'], idle_park_min: 1000 }, // a range this build does not allow
    },
    {
      id: 'home',
      name: 'Home',
      kind: 'fixed',
      order: 2,
      notify: 'all',
      archived: false,
      created_at: at,
      session: 'dedicated',
      session_opts: { mcp_allow: { newer: 'shape' } }, // unreadable here: the app sees { mcp_allow: [] }
    },
  ]
  // what this (older) app holds after reading them
  const appThreads: ThreadT[] = macThreads.map((t) => Thread.parse(t))
  const macView = (wire: unknown) => resolveThreadsPatch(macThreads, wire) as Array<Record<string, unknown>>

  describe('a thread patch carries only what the owner changed', () => {
    it('renaming one thread leaves every setting the app could not read as the Mac had it', () => {
      const renamed = appThreads.map((t) => (t.id === 'inbox' ? { ...t, name: 'Mail' } : t))
      const wire = wireThreads(renamed, true, { base: appThreads })
      const after = macView(wire)
      expect(after.find((t) => t.id === 'work')?.session_opts).toEqual({ mcp_allow: ['github'], idle_park_min: 1000 })
      expect(after.find((t) => t.id === 'home')?.session_opts).toEqual({ mcp_allow: { newer: 'shape' } })
      expect(after.find((t) => t.id === 'inbox')?.name).toBe('Mail')
      // an untouched thread is sent as its id and its place, nothing else
      expect(wire.find((t) => t.id === 'home')).toEqual({ id: 'home', order: 2 })
    })
  })
})

// What /share signs must be something the app can sign and the Mac can read, whatever was shared.
describe('share material cannot be sent', () => {
  it('a cut never ends on half an emoji, which cannot be signed', async () => {
    const k = await createDeviceKey()
    for (const m of [
      { text: `${'x'.repeat(31_999)}\u{1f600}tail` },
      { text: 'a', title: `${'x'.repeat(299)}\u{1f600}tail` },
    ]) {
      const { content } = normalizeMaterial({ ...m, files: [] })
      await expect(
        signOwnerFrame({ type: 'message', device_id: k.deviceId, share_content: content }, k.privateKey),
      ).resolves.toBeTruthy()
    }
  })
})

// A frame type or card kind this build does not know shows one plain "update the app" note instead of vanishing. A
// malformed frame of a KNOWN kind is still refused with no note. Runs on the replay harness: scripted socket, fake clock.
describe('unknown needs update', () => {
  let run: Run | null = null
  afterEach(() => {
    run?.stop()
    run = null
  })

  const card = (over: Record<string, unknown> = {}) =>
    buildCard(
      { id: uid('c_'), thread_id: 'general', title: 'Send the invoice to alex@example.com', ...over },
      new Date(START_ISO),
    )
  /** What a newer peer sends: a well-formed card whose kind this build has never heard of. */
  const futureCard = (kind = 'hologram', over: Record<string, unknown> = {}) => ({ ...card(over), kind })

  async function online(r: Run, extra: Record<string, unknown> = {}) {
    r.sock().receive(readyFrame(extra))
    await r.settle()
  }
  const notes = (r: Run, thread = 'general') =>
    (r.client.store.getState().messages[thread] ?? []).filter((m) => m.author === 'system' && m.text === UPDATE_NOTE)
  const cards = (r: Run) => r.client.store.getState().cards
  const lastSeq = (r: Run) => r.client.store.getState().lastSeq

  describe('an unknown card kind', () => {
    it('in ready.open_cards shows one note and keeps the known cards', async () => {
      run = await startRun()
      const known = card({ kind: 'email' })
      await online(run, { open_cards: [known, futureCard()] })
      expect(notes(run)).toHaveLength(1)
      expect(cards(run).map((c) => c.id)).toEqual([known.id])
    })

    it('is told apart from a malformed card of a known kind, which is refused with no note', async () => {
      run = await startRun()
      await online(run)
      const { title: _t, ...noTitle } = card({ kind: 'email' })
      run.sock().receive(srv('card.create', { card: noTitle }))
      const { title: _u, ...futureNoTitle } = futureCard()
      run.sock().receive(srv('card.create', { card: futureNoTitle }))
      run.sock().receive(
        srv('catchup.batch', {
          from_seq: 1,
          to_seq: 2,
          frames: [srv('card.create', { card: noTitle })],
          more: false,
        }),
      )
      await online(run, { open_cards: [noTitle] })
      expect(notes(run)).toHaveLength(0)
      expect(cards(run)).toHaveLength(0)
    })
  })

  describe('a thread id that is an Object.prototype name', () => {
    it('in a catch-up batch keeps lastSeq moving, for a known frame and an unknown one', async () => {
      run = await startRun()
      await online(run)
      const msg = (id: string, thread: string) => ({
        id,
        thread_id: thread,
        author: 'agent',
        kind: 'text',
        text: 'Hello Alex',
        format: 'plain',
        attachments: [],
        via: 'app',
        created_at: START_ISO,
      })
      const stored = (f: Record<string, unknown>, seq: number) => ({ ...f, relay: { seq, received_at: START_ISO } })
      const frames = [
        stored(srv('reply', { message: msg(`m_${uid().slice(-26)}`, 'constructor') }), 2),
        stored(srv('no.such.frame', { thread_id: '__proto__' }), 3),
        stored(srv('card.create', { card: futureCard('hologram', { thread_id: 'constructor' }) }), 4),
      ]
      run.sock().receive(srv('catchup.batch', { from_seq: 1, to_seq: 4, frames, more: false }))
      await run.settle()
      expect(lastSeq(run)).toBe(4)
      expect(notes(run, 'general').length).toBeGreaterThan(0)
    })
  })
})
