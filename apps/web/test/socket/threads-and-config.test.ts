// @vitest-environment node

import { readFileSync } from 'node:fs'
import {
  AgentConfig,
  badgeCount,
  createDeviceKey,
  type MessageT,
  newId,
  parseFrame,
  resolveThreadsPatch,
  ShareContent,
  signOwnerFrame,
  subThreadPatchIssue,
  THREAD_SESSIONS_FEATURE,
  Thread,
  type ThreadT,
} from '@talos-app/protocol'
import { buildCard, FakeBridge, FakeRelay, loadExampleConfig, mkFrame, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ready from '../../../../packages/protocol/fixtures/frames/ready.json'
import { filtersFor, searchCached } from '../../src/features/search/logic.ts'
import { normalizeMaterial } from '../../src/features/share/material.ts'
import { withArchiveToggled } from '../../src/features/threads/archiveTree.ts'
import { type Banner, watchForBanner } from '../../src/features/threads/bannerWatch.ts'
import { reorderThreads, wireThreads } from '../../src/features/threads/manage/useThreadPatch.ts'
import { orderTimelineRows } from '../../src/features/threads/timelineRows.ts'
import { dayLabel } from '../../src/lib/format.ts'
import { replyExcerpt } from '../../src/lib/replyExcerpt.ts'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { UPDATE_NOTE, unknownOfReady } from '../../src/lib/unknownFrames.ts'
import { type FakeWs, resetFakeSockets, FakeWs as Ws } from '../helpers/fake-ws.ts'
import { connectedRig, type Rig } from '../helpers/socket-frames.ts'
import { type Run, readyFrame, START_ISO, srv, startRun, uid } from '../replay/replay-harness.ts'

describe('hunt config conflict settled', () => {
  let relay: FakeRelay
  let client: SocketClient
  let bridge: FakeBridge | undefined
  beforeEach(async () => {
    relay = await new FakeRelay().start()
    client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: `${relay.wsBase}/ws`,
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => true,
    })
    await client.ensureDevice()
    await client.start({ pinned: true })
    await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
  })
  afterEach(async () => {
    client.close()
    await bridge?.close()
    bridge = undefined
    await relay.stop()
  })

  /** Sends a patch and returns how it ends, with the id of the patch frame the relay saw and the config it was based on. */
  async function patch() {
    const seen = relay.frames.filter((f) => f.direction === 'from_app' && f.raw.type === 'config.patch').length
    const outcome = client.patchConfig({ timezone: 'Europe/Paris' }).then(
      () => 'saved',
      (e: { code?: string }) => `refused:${e.code}`,
    )
    await waitFor(
      () => relay.frames.filter((f) => f.direction === 'from_app' && f.raw.type === 'config.patch').length > seen,
      2000,
      'patch',
    )
    const frames = relay.frames.filter((f) => f.direction === 'from_app' && f.raw.type === 'config.patch')
    const id = frames[frames.length - 1]?.raw.id as string
    const cfg = client.store.getState().config
    if (!cfg) throw new Error('no config')
    return { outcome, id, cfg }
  }

  const sync = (cfg: { rev: number }, extra: Record<string, unknown> = {}) =>
    relay.sendToApps(mkFrame('config.sync', { config: { ...cfg, rev: cfg.rev + 1 }, rev: cfg.rev + 1, ...extra }))
  const refuse = (ref: string, code: string) => relay.sendToApps(mkFrame('error', { ref, code, message: 'refused' }))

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

  it('a refusal after several unrelated syncs still reaches the save', async () => {
    await bridgeAnswersByName()
    const { outcome, id, cfg } = await patch()
    sync(cfg)
    sync({ ...cfg, rev: cfg.rev + 1 })
    refuse(id, 'config_field_forbidden')
    expect(await outcome).toBe('refused:config_field_forbidden')
  })

  it('the save settles on its own applied sync, whatever syncs came before it', async () => {
    await bridgeAnswersByName()
    const { outcome, id, cfg } = await patch()
    sync(cfg)
    sync({ ...cfg, rev: cfg.rev + 1 }, { applied: id })
    expect(await outcome).toBe('saved')
  })

  /** What a presence frame says of the connected bridge. */
  const presence = (features: string[], online = true) =>
    relay.sendToApps(
      mkFrame('presence', { bridge_online: online, last_seen: new Date().toISOString(), queue_depth: 0, features }),
    )
  const lists = (feature: string) => () => client.store.getState().presence.features?.includes(feature) === true

  it('the first save after opening the app is refused, not saved, when an agent card was applied first', async () => {
    // the app opens on a Mac that is already connected: only `ready` says what its bridge is
    client.close()
    bridge = new FakeBridge({
      relayWs: relay.wsBase,
      key: relay.bridgeKey,
      features: [THREAD_SESSIONS_FEATURE],
      verifyOwner: false, // the test answers the save itself
    })
    await bridge.connect()
    client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: `${relay.wsBase}/ws`,
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => true,
    })
    await client.ensureDevice()
    await client.start({ pinned: true })
    await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
    expect(lists(THREAD_SESSIONS_FEATURE)()).toBe(true)
    const { outcome, id, cfg } = await patch()
    sync(cfg)
    refuse(id, 'config_conflict')
    expect(await outcome).toBe('refused:config_conflict')
    expect(client.store.getState().config?.timezone).not.toBe('Europe/Paris')
  })

  it('the first save after the bridge comes back is refused, not saved, when an agent card was applied first', async () => {
    presence([THREAD_SESSIONS_FEATURE], false)
    presence([THREAD_SESSIONS_FEATURE])
    await waitFor(lists(THREAD_SESSIONS_FEATURE), 2000, 'features')
    const { outcome, id, cfg } = await patch()
    sync(cfg)
    refuse(id, 'config_conflict')
    expect(await outcome).toBe('refused:config_conflict')
  })
})

describe('archive parent', () => {
  const mk = (id: string, order: number, extra: Partial<ThreadT> = {}): ThreadT =>
    ({
      id,
      name: id,
      kind: 'fixed',
      order,
      notify: 'all',
      archived: false,
      created_at: '2026-10-28T00:00:00.000Z',
      ...extra,
    }) as ThreadT
  function cfg(threads: ThreadT[]) {
    const base = loadExampleConfig('default')
    return AgentConfig.parse({ ...base, threads: [...base.threads, ...threads] })
  }
  function macVerdict(before: ReturnType<typeof cfg>, id: string) {
    const list = withArchiveToggled(before.threads as ThreadT[], id)
    const wire = wireThreads(list, true, { base: before.threads as ThreadT[] })
    const after = { ...before, threads: resolveThreadsPatch(before.threads, wire) as ThreadT[] }
    return { issue: subThreadPatchIssue(before, after, { macSupports: true }), after: after.threads as ThreadT[] }
  }

  describe('archive / restore on a thread tree builds a patch the Mac accepts', () => {
    it('Archive on a parent takes its live sub-threads with it', () => {
      const c = cfg([mk('project', 10), mk('docs', 11, { parent_id: 'project' })])
      const { issue, after } = macVerdict(c, 'project')
      expect(issue).toBeNull()
      expect(after.find((t) => t.id === 'docs')?.archived).toBe(true)
      expect(after.find((t) => t.id === 'project')?.archived).toBe(true)
    })
    it('Restore on a sub-thread under an archived parent restores the parent too', () => {
      const c = cfg([mk('project', 10, { archived: true }), mk('docs', 11, { parent_id: 'project', archived: true })])
      const { issue, after } = macVerdict(c, 'docs')
      expect(issue).toBeNull()
      expect(after.find((t) => t.id === 'docs')?.archived).toBe(false)
      expect(after.find((t) => t.id === 'project')?.archived).toBe(false)
    })
  })
})

// The app drops a deleted thread's unread when the Mac's config says it is deleted, live and on the next connect, so the app
// icon's number (badgeCount over the store) never counts messages no screen can clear.
describe('deleted thread unread', () => {
  let client: SocketClient
  let ws: FakeWs
  const AT = '2026-10-31T12:00:00.000Z'
  const st = () => client.store.getState()
  const badge = () => badgeCount({ cards: [], unread: st().unread, threads: st().threads }, 0)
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

  it('a config that deletes a thread drops its unread, and a late reply there does not bring it back', () => {
    ws.deliver('config.sync', configFrame([...cfg.threads, old], []))
    reply('old')
    reply('general')
    reply('unlisted')
    expect(st().unread).toEqual({ old: 1, general: 1, unlisted: 1 })
    ws.deliver('config.sync', configFrame(cfg.threads, ['old']))
    expect(st().unread).toEqual({ general: 1, unlisted: 1 })
    reply('old')
    expect(st().unread).toEqual({ general: 1, unlisted: 1 })
    expect(badge()).toBe(2)
  })

  it('a `ready` whose counts still have the deleted thread is taken without it', () => {
    readyWith({ agent_config: configFrame(cfg.threads, ['old']).config, unread: { old: 3, general: 2 } })
    expect(st().unread).toEqual({ general: 2 })
  })

  it('an older config replayed by catch-up does not take away a listed thread`s unread', () => {
    readyWith({
      agent_config: configFrame([...cfg.threads, old], []).config,
      threads: [...cfg.threads, old],
      unread: { old: 2 },
    })
    const relay = { seq: ++seq, received_at: AT }
    const past = { ...mkFrame('config.sync', configFrame(cfg.threads, ['old'])), relay }
    ws.deliver('catchup.batch', { from_seq: seq, to_seq: seq, frames: [past], more: false })
    expect(st().lastSeq).toBe(seq) // the replay was taken
    expect(st().config?.deleted_threads).toEqual([]) // and `ready`'s newer config stays
    expect(st().unread).toEqual({ old: 2 })
  })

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

    it('a reorder sends the new places and nothing else', () => {
      const wire = wireThreads(reorderThreads(appThreads, ['home', 'work']), true, { base: appThreads })
      expect(wire.map((t) => Object.keys(t).sort())).toEqual([
        ['id', 'order'],
        ['id', 'order'],
        ['id', 'order'],
      ])
      const after = macView(wire)
      expect(after.map((t) => t.id)).toEqual(['inbox', 'home', 'work'])
      expect(after.find((t) => t.id === 'work')?.session_opts).toEqual({ mcp_allow: ['github'], idle_park_min: 1000 })
    })

    it('a changed session setting goes alone; the rest of session_opts stays the Mac’s', () => {
      const edited = appThreads.map((t) =>
        t.id === 'work' ? { ...t, session_opts: { ...t.session_opts, mcp_allow: ['github', 'linear'] } } : t,
      ) as ThreadT[]
      const wire = wireThreads(edited, true, { base: appThreads })
      expect(wire.find((t) => t.id === 'work')).toEqual({
        id: 'work',
        order: 1,
        session_opts: { mcp_allow: ['github', 'linear'] },
      })
      expect(macView(wire).find((t) => t.id === 'work')?.session_opts).toEqual({
        mcp_allow: ['github', 'linear'],
        idle_park_min: 1000,
      })
    })

    it('a new thread goes whole; a cleared colour is said as null to a threads/2 Mac only', () => {
      const fresh = { ...appThreads[1], id: 'new', name: 'New', order: 3, session: undefined, session_opts: undefined }
      const coloured = appThreads.map((t) => (t.id === 'home' ? { ...t, color: 'red' } : t)) as ThreadT[]
      const base = coloured
      const cleared = coloured.map((t) => (t.id === 'home' ? { ...t, color: undefined } : t)) as ThreadT[]
      const wire = wireThreads([...cleared, fresh as ThreadT], true, { base })
      expect(wire.find((t) => t.id === 'new')).toMatchObject({ id: 'new', name: 'New', kind: 'fixed', created_at: at })
      expect(wire.find((t) => t.id === 'home')).toEqual({ id: 'home', order: 2, color: null })
      expect(wireThreads(cleared, false, { base }).find((t) => t.id === 'home')).toEqual({ id: 'home', order: 2 })
    })
  })
})

// What /share signs must be something the app can sign and the Mac can read, whatever was shared.
describe('share material cannot be sent', () => {
  const POST = `https://example.com/post/${'\u6587\u7ae0'.repeat(150)}`

  it('a link that grows past the limit when canonical is kept as text', () => {
    for (const m of [{ text: POST }, { url: POST }]) {
      const { content } = normalizeMaterial({ ...m, files: [] })
      expect(ShareContent.safeParse(content).success).toBe(true)
      expect(content).toEqual({ text: POST })
    }
  })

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

// A reply quote cut at 79 UTF-16 units must not end on half a surrogate pair (#864).
describe('reply excerpt', () => {
  describe('replyExcerpt', () => {
    it('never splits an emoji at the cut', () => {
      const out = replyExcerpt(`${'a'.repeat(78)}🌙 and more text after`)
      expect(out.isWellFormed()).toBe(true)
      expect(out.endsWith('…')).toBe(true)
      expect(out.length).toBeLessThanOrEqual(80)
    })
    it('drops the marks of a formatted message', () => {
      const table = '| Hotel | Nightly |\n| --- | --- |\n| Alto | 120 |'
      expect(replyExcerpt(`### Hotel comparison\n\n${table}`, 'markdown')).toBe('Hotel comparison')
      expect(
        replyExcerpt('## Book these first\n\n- **Train** to `Porto`\n- [Hotel](https://example.com)', 'markdown'),
      ).toBe('Book these first Train to Porto Hotel')
      expect(replyExcerpt(table, 'markdown')).toBe('Hotel · Nightly Alto · 120')
      expect(replyExcerpt('```sh\nls | wc -l\n```', 'markdown')).toBe('ls | wc -l')
    })
  })
})

// Audit O2, the app side: a `ready` with one element this build cannot read still arrives (the app comes online), and
// the owner is told something is not shown, once per field, never for a ready that lost nothing.
describe('unknown ready', () => {
  const fixture = JSON.parse(
    readFileSync(new URL('../../../../packages/protocol/fixtures/frames/ready.json', import.meta.url), 'utf8'),
  ) as Record<string, any>

  function arrive(raw: Record<string, unknown>) {
    const r = parseFrame(raw, { direction: 'relay_to_app' })
    expect(r.ok, 'the ready reaches the app').toBe(true)
    if (!r.ok || r.frame.type !== 'ready') throw new Error('not a ready')
    return unknownOfReady(raw, r.frame).map((u) => u.kind)
  }

  describe('a ready with parts this build left out', () => {
    it('a thread of a newer kind: the ready arrives, and the left-out threads are noted', () => {
      const raw = {
        ...fixture,
        threads: [...fixture.threads, { ...fixture.threads[0], id: 'later', kind: 'from_the_future' }],
      }
      expect(arrive(raw)).toEqual(['ready:threads'])
    })

    it('a status state and a session state from a newer Mac: each noted once', () => {
      const raw = {
        ...fixture,
        statuses: [{ ...fixture.statuses[0], state: 'daydreaming' }],
        session_state: { ...fixture.session_state, a_newer_key: true },
      }
      expect(arrive(raw).sort()).toEqual(['ready:session_state', 'ready:statuses'])
    })

    it('a ready that lost nothing notes nothing', () => {
      expect(arrive(fixture)).toEqual([])
      const { session_state: _s, ...without } = fixture // a field that was never sent is not a loss
      expect(arrive(without)).toEqual([])
    })
  })
})

// Issue 1961: a day heading never goes back to an earlier day, whatever order the row times are in.
describe('day heading order', () => {
  const now = new Date()
  const at = (daysAgo: number, h: number, m: number) =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, h, m).toISOString()
  // The rows' own clock: a run just after midnight must not find today's rows ahead of now.
  const noon = Date.parse(at(0, 12, 0))
  const row = (id: string, author: MessageT['author'], created_at: string, seq?: number): MessageT => ({
    id,
    thread_id: 'general',
    author,
    kind: 'text',
    text: id,
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at,
    ...(seq !== undefined ? { seq } : {}),
  })
  const headings = (rows: ReturnType<typeof orderTimelineRows>) =>
    rows.map((r) => dayLabel(r.at)).filter((d, i, days) => i === 0 || d !== days[i - 1])

  describe('a message that waited in the outbox across midnight', () => {
    let rig: Rig
    beforeEach(async () => {
      rig = await connectedRig()
    })
    afterEach(async () => {
      await rig.stop()
    })

    it('is stored below the reply that landed first, with no second Yesterday heading', async () => {
      const stamp = (seq: number, received_at: string) => ({ relay: { seq, received_at } })
      const early = newId('m')
      rig.relay.sendToApps(mkFrame('reply', { message: row(early, 'agent', at(1, 22, 0)), ...stamp(5, at(1, 22, 0)) }))
      await waitFor(() => rig.client.store.getState().messages.general?.length === 1, 2000, 'first')
      // Send pressed at 23:58 yesterday with no signal: the optimistic row, as the composer adds it.
      const mine = newId('m')
      rig.client.store.setState((s) => ({
        ...s,
        messages: { ...s.messages, general: [...(s.messages.general ?? []), row(mine, 'owner', at(1, 23, 58))] },
      }))
      // A scheduled job's reply lands at 00:05 today, then the message is stored at 00:10.
      const job = newId('m')
      rig.relay.sendToApps(mkFrame('reply', { message: row(job, 'agent', at(0, 0, 5)), ...stamp(6, at(0, 0, 5)) }))
      rig.relay.sendToApps(
        mkFrame('message.stored', {
          client_msg_id: mine,
          message: row(mine, 'owner', at(0, 0, 10), 7),
          ...stamp(7, at(0, 0, 10)),
        }),
      )
      await waitFor(
        () => rig.client.store.getState().messages.general?.find((m) => m.id === mine)?.seq === 7,
        2000,
        'stored',
      )
      const s = rig.client.store.getState()
      const rows = orderTimelineRows(s.messages.general ?? [], s.cards, noon)
      expect(headings(rows)).toEqual(['Yesterday', 'Today'])
      // Only the heading's time moves: the bubble still shows when Send was pressed.
      expect(rows.find((r) => r.key === mine)?.message?.created_at).toBe(at(1, 23, 58))
    })
  })
})

// D18: the jump banner against the REAL socket client. It stores a live reply in two writes (the message, then the
// unread bump), which a hand-written store update does not do.
describe('banner real client', () => {
  let relay: FakeRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  const reply = (thread_id: string, text: string, over: Record<string, unknown> = {}, silent = false) =>
    mkFrame('reply', {
      ...(silent ? { silent: true } : {}),
      message: {
        id: newId('m'),
        thread_id,
        author: 'agent',
        kind: 'text',
        text,
        format: 'markdown',
        attachments: [],
        via: 'app',
        created_at: new Date().toISOString(),
        ...over,
      },
    })

  async function online() {
    relay = await new FakeRelay().start()
    const client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: `${relay.wsBase}/ws`,
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => true,
    })
    await client.ensureDevice()
    await client.start({ pinned: true })
    await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
    return { client, relay }
  }

  describe('jump banner on the real socket client', () => {
    it('a live reply in another thread fires the banner; the one on screen does not', async () => {
      const { client, relay } = await online()
      try {
        const shown: Banner[] = []
        const off = watchForBanner(
          client.store,
          () => 'general',
          (b) => shown.push(b),
        )
        // the first thread that is not the one on screen
        const other = client.store.getState().threads.find((t) => t.id !== 'general' && !t.archived)
        if (!other) throw new Error('the fake relay config has no second thread')
        relay.sendToApps(reply('general', 'on screen'))
        relay.sendToApps(reply(other.id, 'news for you'))
        await waitFor(() => (client.store.getState().unread[other.id] ?? 0) === 1, 3000, 'unread')
        await waitFor(() => shown.length > 0, 1000, 'banner')
        expect(shown.map((b) => b.snippet)).toEqual(['news for you'])
        expect(shown[0]?.threadId).toBe(other.id)
        off()
      } finally {
        client.close()
      }
    })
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
    it('on the live path shows one note and no card', async () => {
      run = await startRun()
      await online(run)
      run.sock().receive(srv('card.create', { card: futureCard() }))
      await run.settle()
      expect(notes(run)).toHaveLength(1)
      expect(cards(run)).toHaveLength(0)
    })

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

  describe('the note rules in detail', () => {
    it('an unknown live frame leaves lastSeq where it was', async () => {
      run = await startRun()
      await online(run)
      const before = lastSeq(run)
      run
        .sock()
        .receive({ ...srv('card.create', { card: futureCard() }), relay: { seq: before + 40, received_at: START_ISO } })
      run.sock().receive({ ...srv('no.such.frame', {}), relay: { seq: before + 41, received_at: START_ISO } })
      await run.settle()
      expect(notes(run).length).toBeGreaterThan(0)
      expect(lastSeq(run)).toBe(before)
    })
  })
})
