// gate-reads: packages/protocol/fixtures/frames/*
// What one unreadable or newer value in a frame costs: that value, never the message or the connection.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, test } from 'vitest'
import { HealthStatus } from '../src/health.ts'
import { routes } from '../src/http.ts'
import { newId } from '../src/ids.ts'
import {
  appMeetsMin,
  asReplyOutcome,
  classifyUnparsed,
  DURABLE_FRAME_TYPES,
  EVENTS,
  eventInfo,
  FOLDER_LIST_MAX,
  FRAME_SETS,
  FRAME_TABLE,
  fileTypeAllowed,
  frameSchemas,
  HealthBeat,
  HookDigestFrame,
  HookEventFrame,
  looksSigned,
  MAIN_STATES,
  Message,
  mainBeatOf,
  mainStateOf,
  NormalizedEvent,
  newerInParsed,
  ownValue,
  PROTOCOL_VERSION,
  parseFrame,
  routes as protocolRoutes,
  quoteVisible,
  ReadyFrame,
  RelayDescriptorRead,
  ReplyFrame,
  SessionControlFrame,
  sentFileType,
  storedMime,
  ThreadSessionControlFrame,
  WorkerStatusItem,
  WorkersStatus,
} from '../src/index.ts'
import { ReadinessReport } from '../src/readiness.ts'
import { loadFixtures } from './helpers.ts'

describe('error code tolerant', () => {
  // Audit O5: an error code from a newer build must not drop the frame that carries it. An `error` the relay drops leaves a
  // refused card.resolve never rolled back; a result the app drops leaves its pending request waiting forever. The code
  // reads as 'internal' and the message (or text) keeps the words; anything that is not a short string is still refused.
  const fx = loadFixtures()
  const CARRIERS = [
    ['error', 'relay_to_app'],
    ['error', 'bridge_to_relay'],
    ['session.control.result', 'bridge_to_relay'],
    ['agent.recover.result', 'bridge_to_relay'],
  ] as const

  describe('an error code this build does not know', () => {
    for (const [type, direction] of CARRIERS) {
      it(`${type} (${direction}) still arrives, as 'internal', with its words`, () => {
        const raw = { ...fx[type], code: 'from_a_newer_mac' }
        const r = parseFrame(raw, { direction })
        expect(r.ok).toBe(true)
        if (!r.ok || !('code' in r.frame)) throw new Error('not parsed')
        expect(r.frame.code).toBe('internal')
        const words = type === 'error' ? 'message' : 'text'
        expect((r.frame as Record<string, unknown>)[words]).toBe(fx[type][words])
      })
    }

    it('is still a sign of a newer peer: newerInParsed says so for it, and only for it', () => {
      for (const [type] of CARRIERS)
        expect(newerInParsed({ ...fx[type], code: 'from_a_newer_mac' })).toEqual({ kind: 'newer_shape', type })
      expect(newerInParsed(fx.error)).toEqual({ kind: 'broken' }) // a code this build lists
      expect(newerInParsed({ ...fx['session.control.result'], code: undefined })).toEqual({ kind: 'broken' })
      expect(newerInParsed({ ...fx.status, code: 'from_a_newer_mac' })).toEqual({ kind: 'broken' }) // not a code frame
      expect(newerInParsed(null)).toEqual({ kind: 'broken' })
    })
  })
})

describe('newer peer', () => {
  // What a frame that did not parse says about itself: a newer peer's frame, or just a broken one. Real frames come from the
  // golden fixtures; the "newer" ones are those same frames with the one change a later build would make.
  const fixtures = loadFixtures()
  const replyFixture = () => structuredClone(fixtures.reply) as Record<string, unknown>

  const dir = 'relay_to_app' as const

  describe('classifyUnparsed', () => {
    it('a frame type nobody here knows is a newer peer, named by its type', () => {
      expect(classifyUnparsed({ type: 'hologram.show', id: 'x' }, dir)).toEqual({
        kind: 'unknown_type',
        type: 'hologram.show',
      })
    })

    it('a field this build does not list on a strict (owner-signed) frame is a newer peer', () => {
      const f = { ...(fixtures.message as Record<string, unknown>), shiny_new_field: 1 }
      expect(parseFrame(f, { direction: 'app_to_relay' }).ok).toBe(false)
      expect(classifyUnparsed(f, 'app_to_relay')).toEqual({ kind: 'newer_shape', type: 'message' })
    })

    it('a known type with an enum value this build does not list is a newer peer', () => {
      const base = replyFixture() as { message: Record<string, unknown> }
      const f = { ...base, message: { ...base.message, kind: 'hologram' } }
      expect(parseFrame(f, { direction: dir }).ok).toBe(false)
      expect(classifyUnparsed(f, dir)).toEqual({ kind: 'newer_shape', type: 'reply' })
    })

    it('a known type with a missing or wrong-typed field is broken, not newer', () => {
      const { message: _m, ...noMessage } = replyFixture() as Record<string, unknown>
      expect(classifyUnparsed(noMessage, dir)).toEqual({ kind: 'broken' })
      expect(classifyUnparsed({ ...replyFixture(), id: 12 }, dir)).toEqual({ kind: 'broken' })
    })
  })

  describe('signed frames', () => {
    it('looksSigned also catches an unknown type that carries a signature field', () => {
      expect(looksSigned({ type: 'future.owner.thing', osig: 'x' })).toBe(true)
      expect(looksSigned({ type: 'future.owner.thing', owner_sig: 'x' })).toBe(true)
      expect(looksSigned({ type: 'hologram.show' })).toBe(false)
      expect(looksSigned(null)).toBe(false)
    })
  })
})

describe('ready tolerant', () => {
  // Protocol audit O2: one element an older app cannot read inside `ready` (a thread kind or notify mode it does not know, a
  // status state, a key a newer Mac added to the strict session state) must cost that element, never the whole frame. A
  // `ready` that does not parse never arrives, and the app sits on "connecting" for good.
  const ready = loadFixtures().ready as Record<string, any>

  const parse = (over: Record<string, unknown>) => {
    const r = ReadyFrame.safeParse({ ...ready, ...over })
    expect(r.success, r.success ? '' : JSON.stringify(r.error.issues.slice(0, 2))).toBe(true)
    return r.success ? r.data : undefined
  }

  describe('a ready with one element this build cannot read', () => {
    it('a thread of a newer kind is left out; the other threads and the frame stay', () => {
      const newer = { ...ready.threads[0], id: 'later', kind: 'a_kind_from_the_future' }
      const d = parse({ threads: [...ready.threads, newer] })
      expect(d?.threads?.map((t) => t.id)).toEqual(['general', 'inbox'])
    })

    it('a thread with a newer notify mode is left out, not the frame', () => {
      const d = parse({ threads: [{ ...ready.threads[0], notify: 'only_on_tuesdays' }, ready.threads[1]] })
      expect(d?.threads?.map((t) => t.id)).toEqual(['inbox'])
    })

    it('a status with a newer state is left out; the other statuses stay', () => {
      const d = parse({
        statuses: [...ready.statuses, { thread_id: 'inbox', state: 'daydreaming', since: ready.statuses[0].since }],
      })
      expect(d?.statuses?.map((s) => s.thread_id)).toEqual(['general'])
    })

    it('a session state with a key a newer Mac added drops that field only', () => {
      const d = parse({ session_state: { ...ready.session_state, a_newer_key: 1 } })
      expect(d?.session_state).toBeUndefined()
      expect(d?.threads?.length).toBe(2)
    })

    it('an unreadable session inventory, session list or agents snapshot drops that field only', () => {
      expect(
        parse({ session_inventory: { ...ready.session_inventory, commands: 'not a list' } })?.session_inventory,
      ).toBeUndefined()
      const list = [{ ...ready.session_list[0], kind: 'a_kind_from_the_future' }, ready.session_list[1]]
      expect(parse({ session_list: list })?.session_list?.map((x) => x.id)).toEqual(['cloud_example_1'])
      expect(parse({ session_agents: { ...ready.session_agents, rows: 'not a list' } })?.session_agents).toBeUndefined()
    })
  })
})

describe('ready read upto', () => {
  // `ready.read_upto`: the relay's per-thread read mark. An older relay omits it; a junk value costs only the field.
  const fixtures = loadFixtures()

  describe('ready.read_upto', () => {
    it('a bad value drops the field, not the whole ready', () => {
      const r = ReadyFrame.safeParse({ ...fixtures.ready, read_upto: { general: -4 } })
      expect(r.success).toBe(true)
      if (r.success) expect(r.data.read_upto).toBeUndefined()
    })
  })
})

describe('message actions', () => {
  // A chat message may carry client-side actions (today only "open this thread's terminal"). The field is optional and read with a catch,
  // so a peer that does not know it (or a value it cannot read) shows the plain text, and nothing here can carry authority: an action
  // only moves the app to a screen.
  const base = {
    id: newId('m'),
    thread_id: 'trip',
    author: 'system',
    kind: 'text',
    text: 'Trip has been quiet.',
    created_at: '2026-11-26T15:00:00.000Z',
  }

  describe('Message.actions', () => {
    test('a kind this build does not know, a bad thread, too many, or a non-list: the field reads as absent and the message still parses', () => {
      for (const actions of [
        [{ kind: 'open_url', thread: 'trip' }],
        [{ kind: 'open_terminal', thread: 'NOT A THREAD!' }],
        [{ kind: 'open_terminal' }],
        Array.from({ length: 9 }, () => ({ kind: 'open_terminal', thread: 'trip' })),
        'open_terminal',
        { kind: 'open_terminal', thread: 'trip' },
      ]) {
        const m = Message.parse({ ...base, actions })
        expect(m.actions).toBeUndefined()
        expect(m.text).toBe(base.text)
      }
    })
  })
})

describe('message choices', () => {
  // Message.choices: the short answers an agent text message offers. Optional and read with a catch, so an older peer shows the
  // plain text and a value this build cannot read never takes the message down.
  const base = {
    id: newId('m'),
    thread_id: 'trip',
    author: 'agent',
    kind: 'text',
    text: 'Shall I book it?',
    created_at: '2026-11-26T15:00:00.000Z',
  }

  describe('Message.choices', () => {
    test('too many, too long, empty, a repeat, an untidy or non-text value: absent, and the message still parses', () => {
      for (const choices of [
        ['a', 'b', 'c', 'd', 'e'],
        ['x'.repeat(81)],
        [],
        [''],
        ['Yes', 'Yes'],
        [' Yes'],
        ['two\nlines'],
        ['hid\u202eden'],
        [1],
        'Yes',
      ]) {
        const m = Message.parse({ ...base, choices })
        expect(m.choices).toBeUndefined()
        expect(m.text).toBe(base.text)
      }
      expect(Message.parse({ ...base, choices: ['x'.repeat(80)] }).choices).toEqual(['x'.repeat(80)])
    })
  })
})

describe('main take', () => {
  // "Have Main take it" from the thread's own line (no automatic hand-over to Main, 12-15): a thread whose messages are parked shows a line
  // with the count, and a button that sends `main_take` with the hash of the list the owner saw. Pure schema checks: an older page keeps
  // every other field, an older relay is never sent the action (it is behind MAIN_TAKE_FEATURE), and the action names its list or nothing.
  const at = '2026-12-15T12:00:00.000Z'

  describe('WorkerStatusItem.waiting', () => {
    it('a value this build cannot read costs only that field, never the item', () => {
      for (const bad of [
        { count: 0, ids_hash: 'a', oldest_at: at },
        { count: 2, ids_hash: '', oldest_at: at },
        { count: 2, ids_hash: 'a', oldest_at: 'soon' },
        { count: 'two', ids_hash: 'a', oldest_at: at },
        'waiting',
      ])
        expect(WorkerStatusItem.parse({ thread_id: 'trip', state: 'live', waiting: bad })).toEqual({
          thread_id: 'trip',
          state: 'live',
        })
    })
  })

  describe('thread.session.control main_take', () => {
    const base = {
      v: 1,
      type: 'thread.session.control',
      id: '01JBF3V7Q8K2M4N6P8R0S1T2V3',
      ts: at,
      device_id: 'd_abcdefghijklmnopqrst',
      osig: 'A'.repeat(86),
      control_id: '01JBF3V7Q8K2M4N6P8R0S1T2V4',
      thread_id: 'trip',
    }
    it('a main_take with no list, or another action naming one, is refused', () => {
      expect(ThreadSessionControlFrame.safeParse({ ...base, action: 'main_take' }).success).toBe(false)
      expect(ThreadSessionControlFrame.safeParse({ ...base, action: 'park', ids_hash: 'x' }).success).toBe(false)
      expect(ThreadSessionControlFrame.safeParse({ ...base, action: 'park' }).success).toBe(true)
    })
  })
})

describe('main state', () => {
  // The supervisor's run/main-state as one word (main-state.ts): its contract is Hestia's (apps/bridge/src/supervisor/main-state.ts).
  describe('mainStateOf', () => {
    it('reads the first line: four states as themselves, any waiting kind as waiting', () => {
      expect(mainStateOf('main=signin\n')).toBe('signin')
      expect(mainStateOf('main=running')).toBe('running')
      expect(mainStateOf('main=starting\n')).toBe('starting')
      expect(mainStateOf('main=stopped\n')).toBe('stopped')
      // the first line says running even while Claude is unreachable: only the beat reads the second (mainBeatOf)
      expect(mainStateOf('main=running\napi=unreachable\n')).toBe('running')
      expect(mainBeatOf('main=running\napi=unreachable\n')).toBe('api_unreachable')
      expect(mainBeatOf('main=running\n')).toBe('running')
      expect(mainBeatOf('main=stopped\napi=unreachable\n')).toBe('stopped')
      for (const k of [
        'theme',
        'security_notes',
        'trust',
        'mcp_consent',
        'dev_channels',
        'api_key',
        'bypass',
        'unknown',
        'a_new_kind',
      ])
        expect(mainStateOf(`main=waiting:${k}\n`), k).toBe('waiting')
      expect(mainStateOf('main=waiting:unknown\nthe screen, which never leaves the machine\n')).toBe('waiting')
    })
    it('the beat takes the five words and drops any other (an older relay never fails a whole beat on a new word)', () => {
      const b = {
        bridge: { version: 'v', started_at: '2026-11-12T00:00:00.000Z' },
        mod: { state: 'absent', last_seen: null, expected: false },
        tts: false,
        stt: false,
        sqlite: { fts5: true },
      }
      for (const m of MAIN_STATES) expect(HealthBeat.parse({ ...b, main: m }).main).toBe(m)
      expect(HealthBeat.parse({ ...b, main: 'dreaming' }).main).toBeUndefined()
      expect(HealthBeat.parse(b).main).toBeUndefined()
    })
  })
})

describe('event body', () => {
  // `NormalizedEvent.body` (#2060): the whole message text, optional, for the agent only. An event without it still parses
  // (an old integration or relay), an old reader that has no such field drops it without refusing the frame, and the app's
  // inbox item never carries it.
  const EVENT = {
    id: 'e_01JBF3WA0H1J2K3M4N5P6Q7R8S',
    source: 'slack',
    connection: 'cn_0123456789abcdefghijkl',
    kind: 'slack.dm',
    title: 'Direct message from @U0SENDER01',
    summary: '@U0SENDER01: the start…',
    actor: { id: 'U0SENDER01' },
    ts: '2030-01-01T00:00:00.000Z',
    thread: 'inbox',
    work: false,
    priority: 'high',
    dedup_key: 'slack:Ev0A',
  }
  const frame = (event: object) => ({
    v: 1,
    id: '01JBF3WA0H1J2K3M4N5P6Q7R8S',
    ts: '2030-01-01T00:00:00.000Z',
    type: 'hook.event',
    event,
    delivery: 'live',
  })
  /** The event schema as an older build had it: no `body`, and no `.strict()` (a plain z.object). */
  const OLD = NormalizedEvent.omit({ body: true })

  describe('NormalizedEvent.body', () => {
    it('an old reader takes the new event and drops the body; the new reader takes an old event', () => {
      const withBody = { ...EVENT, body: 'the whole text' }
      const old = OLD.safeParse(withBody)
      expect(old.success).toBe(true)
      expect(old.success && 'body' in old.data).toBe(false)
      expect(OLD.safeParse(EVENT).success && NormalizedEvent.safeParse(EVENT).success).toBe(true)
      // the frames that carry an event are plain objects too: a body does not make them unreadable
      expect(HookEventFrame.safeParse(frame(withBody)).success).toBe(true)
      expect(
        HookDigestFrame.safeParse({
          ...frame(withBody),
          type: 'hook.digest',
          window: { start: EVENT.ts, end: EVENT.ts },
          threads: [],
          events: [withBody],
        }).success,
      ).toBe(true)
    })
  })
})

describe('events', () => {
  // The one registry of named events (docs/HOOKS-AND-COMMANDS.md B2). Names, payload shapes and the moved constants.
  const CARD = 'c_01HZX0000000000000000000AA'

  describe('the events registry', () => {
    test('each payload is ids and enums only: it parses a real shape and refuses an extra key such as a path', () => {
      const good: Record<string, Record<string, unknown>> = {
        'thread.folder_chosen': { thread_id: 'trip', cleared: false },
        'dialog.card_posted': { dialog_kind: 'dev_channels', thread_id: 'main', card_id: CARD },
        'dialog.card_answered': { dialog_kind: 'login', thread_id: 'main', card_id: CARD, choice: null },
        'thread.created': { thread_id: 'trip', source: 'agent_card' },
        'thread.renamed': { thread_id: 'trip', source: 'owner' },
        'thread.archived': { thread_id: 'trip', source: 'agent_trust' },
        'thread.unarchived': { thread_id: 'trip', source: 'agent_card' },
        'setting.changed': { setting: 'threads.topic', thread_id: 'trip', source: 'agent_card' },
        'bug.reported': {
          report_id: '01HZX0000000000000000000AA',
          device_id: 'd_abcdefghijklmnopqrst',
          webhook: 'off',
          bridge: 'queued',
        },
      }
      for (const e of EVENTS) {
        const fields = good[e.name]
        expect(fields, `a sample for ${e.name}`).toBeDefined()
        expect(e.payload.safeParse(fields).success, e.name).toBe(true)
        expect(e.payload.safeParse({ ...fields, path: '/home/example/secret' }).success, `${e.name} + path`).toBe(false)
      }
      expect(
        eventInfo('thread.folder_chosen')?.payload.safeParse({ thread_id: 'Not A Thread', cleared: true }).success,
      ).toBe(false)
    })
  })
})

describe('turn push', () => {
  // The turn push frame (turn-push.ts): bridge to relay only, its fixture parses, and it is read tolerantly (any outcome, a newer field).
  const FIXTURE = JSON.parse(readFileSync(new URL('../fixtures/frames/turn.push.json', import.meta.url), 'utf8'))

  describe('turn.push', () => {
    it("an outcome of any shape, none, or a field a newer bridge adds still parses (the push is today's words, never lost)", () => {
      for (const outcome of ['later', 7, { a: 1 }, undefined])
        expect(parseFrame({ ...FIXTURE, outcome }, { direction: 'bridge_to_relay' }).ok).toBe(true)
      expect(parseFrame({ ...FIXTURE, card_id: 'c_x' }, { direction: 'bridge_to_relay' }).ok).toBe(true)
      expect(asReplyOutcome(7)).toBeUndefined()
    })
  })

  describe('reply push: false', () => {
    const reply = JSON.parse(readFileSync(new URL('../fixtures/frames/reply.json', import.meta.url), 'utf8'))

    it("an older relay's reply schema (no push field) still takes the reply and drops the mark, so it pushes as it always did", () => {
      const older = ReplyFrame.omit({ push: true })
      const r = older.safeParse({ ...reply, push: false })
      expect(r.success).toBe(true)
      expect(r.success && 'push' in r.data).toBe(false)
    })
  })
})

describe('health fields', () => {
  // SETTINGS-MAP M4 and M34: two optional additions to the health frames. Both must be invisible to an older peer and must
  // never be a new value in a strict list (an older app would drop the whole status for one new enum value).
  const status = {
    at: '2026-10-29T12:00:00.000Z',
    relay_ok: true,
    relay_problems: [],
    relay: { version: '1', up_since: '2026-10-29T11:00:00.000Z' },
    mac_problems: [],
    bridge: { online: true, last_seen: null, down_since: null },
    mod: { state: 'alive', last_seen: null, expected: true },
    push: { subscriptions: 1, last_ok_at: null, last_error_at: null },
    ntfy: false,
  }

  describe('HealthStatus.limits', () => {
    it('junk in limits drops limits, not the status; an extra key from a newer relay is ignored', () => {
      expect(HealthStatus.parse({ ...status, limits: 'seven days' }).limits).toBeUndefined()
      expect(HealthStatus.parse({ ...status, limits: { buffer_days: -1 } }).limits).toBeUndefined()
      expect(HealthStatus.parse({ ...status, limits: { buffer_days: 7, future: 1 } }).limits).toEqual({
        buffer_days: 7,
      })
    })
  })

  describe('relay.release (which release the relay is on)', () => {
    it('junk degrades that one field, never the status', () => {
      for (const junk of [5, 'x'.repeat(200), { a: 1 }]) {
        const parsed = HealthStatus.parse({ ...status, relay: { ...status.relay, release: junk } })
        expect(parsed.relay.release).toBeUndefined()
        expect(parsed.relay.version).toBe('1')
      }
    })
  })
})

describe('http release', () => {
  describe('/healthz and /api/me: release', () => {
    const me = {
      device_pinned: false,
      has_passkey: true,
      rp_id: 'relay.example.com',
      version: 'abc1234',
      bridge_online: true,
    }
    it('a junk release degrades that field, not the answer', () => {
      expect(routes.healthz.res.parse({ ok: true, version: 'abc1234', release: 7 }).release).toBeUndefined()
      expect(routes.me.res.parse({ ...me, release: 'x'.repeat(200) }).version).toBe('abc1234')
    })
  })
})

describe('relay descriptor', () => {
  const good = {
    protocol: PROTOCOL_VERSION,
    relay_version: '1.2.3',
    relay_id: 'r_abcdefghijklmnopqrst',
    kind: 'self',
    min_app: '1.0.0',
  }

  describe('RelayDescriptorRead', () => {
    it('ignores extra fields a newer relay may add', () => {
      const r = RelayDescriptorRead.parse({ ...good, extra: 'x', protocol: 2 })
      expect(r).toEqual({ ...good, protocol: 2 })
    })
  })

  describe('appMeetsMin', () => {
    it('is true for newer or equal, false for older or unreadable', () => {
      expect(appMeetsMin('1.2.0', { min_app: '1.1.9' })).toBe(true)
      expect(appMeetsMin('1.1.9', { min_app: '1.1.9' })).toBe(true)
      expect(appMeetsMin('1.1.8', { min_app: '1.1.9' })).toBe(false)
      expect(appMeetsMin('10.0.0', { min_app: '9.9.9' })).toBe(true)
      expect(appMeetsMin('garbage', { min_app: '0.0.0' })).toBe(false)
      expect(appMeetsMin('', { min_app: '0.0.0' })).toBe(false)
    })
  })
})

describe('readiness', () => {
  it('only shares the measurements used by welcome, including optional installer progress', () => {
    const account = { signedIn: true, planLabel: 'Claude Pro Subscription', problem: null }
    const install = { phase: 'installing', reason: null }
    const claude = { found: true, tooOld: false, install }
    expect(
      ReadinessReport.parse({
        claude: { ...claude, version: '1.2.3', install: { ...install, at: 'now' } },
        account: { ...account, tokenSource: 'claude.ai', email: 'alex@example.com' },
        mainRuntime: 'sdk',
      }),
    ).toEqual({ claude, account })
    expect(ReadinessReport.parse({ claude: { found: false, tooOld: null }, account }).claude.install).toBeUndefined()
  })
})

describe('wake me', () => {
  // The wake_me shapes the app reads (docs/OPTION-C.md "Wake me"): pending wakes ride in `workers.status`, read one row at a
  // time, so a row this build can't read costs that row and never the frame; an older bridge sends none; a cancel is one more
  // `thread.session.control` action; and a fired wake is its own channel kind.
  const base = {
    supported: true,
    supervisor_online: true,
    governor: { state: 'ok' },
    at: '2026-10-05T11:29:00.000Z',
  }
  const good = { id: 'talos-wake-abcdefghijkl', at: '2026-10-05T12:00:00.000Z', note: 'Check the build.' }

  describe('pending wakes in workers.status', () => {
    test('one unreadable row is dropped, the rest and the frame are kept', () => {
      const s = WorkersStatus.parse({
        ...base,
        threads: [
          { thread_id: 'work', state: 'live', wakes: [{ id: 'nope', at: 'soon', note: 1 }, good], wakes_total: 2 },
        ],
        main_wakes: [good, { id: good.id }],
      })
      expect(s.threads[0]?.wakes).toEqual([good])
      expect(s.threads[0]?.state).toBe('live')
      expect(s.main_wakes).toEqual([good])
    })
  })
})

describe('heartbeat hash quote', () => {
  // R1-1 and R1-3: one visible quoting form shared by the card and the app, and one config hash the app and the bridge both call.
  describe('quoteVisible', () => {
    it('JSON-quotes after the escape: bidi and zero-width characters become visible markers, and quotes stay visible', () => {
      expect(quoteVisible('a‮b')).toBe('"a⟦U+202E⟧b"')
      expect(quoteVisible('a​b')).toBe('"a⟦U+200B⟧b"')
      expect(quoteVisible('x "y"')).toBe('"x \\"y\\""')
    })
  })
})

describe('thread id names', () => {
  // A thread id is used as an object key in the app and the relay. A name that every object already has (`constructor`)
  // makes `messages[id]` find a function, not "nothing yet". NEW ids avoid such names; ids already stored still parse,
  // or a config.json written before the rule would stop the bridge and a ready frame would fail as a whole.
  describe('ThreadId parsing never gets stricter', () => {
    it('a ready frame carrying a thread, an unread count and a read mark called constructor parses whole', () => {
      const t = '2026-10-28T15:00:00.000Z'
      const r = ReadyFrame.safeParse({
        v: 1,
        id: '01JBF3V7Q8K2M4N6P8R0S1T2V3',
        ts: t,
        type: 'ready',
        session_id: 'rs_x',
        policy: { max_frame_bytes: 262144, ping_ms: 25000 },
        server_seq: 0,
        presence: { bridge_online: true, last_seen: t, queue_depth: 0 },
        threads: [{ id: 'constructor', name: 'Constructor', kind: 'agent', order: 1, created_at: t }],
        unread: JSON.parse('{"constructor":2}'),
      })
      expect(r.success, JSON.stringify(r.error?.issues)).toBe(true)
    })
  })

  describe('ownValue', () => {
    it('reads an own key, and reads a prototype-named key that is not set as absent', () => {
      const rec: Record<string, number> = { general: 3 }
      expect(ownValue(rec, 'general')).toBe(3)
      expect(ownValue(rec, 'constructor')).toBeUndefined()
      expect(ownValue(rec, '__proto__')).toBeUndefined()
      expect(ownValue(rec, 'toString')).toBeUndefined()
    })
  })
})

describe('card code frame', () => {
  // `card.code` (feature card-code/1): the one-time pairing code of a `peer link` card, sent once by the Mac to the app socket that
  // approved the card. It is a transient frame: never durable, consumed or stamped, and its schema is strict with no defaults, so a frame
  // that parses is exactly what was sent. MUST_REJECT lists the bodies it refuses; the control is the same frame without the fault.
  const good = () => structuredClone(loadFixtures()['card.code']) as Record<string, unknown>
  const _set = (
    name: string,
    k: string,
    v: unknown,
  ): [string, (f: Record<string, unknown>) => Record<string, unknown>] => [name, (f) => ({ ...f, [k]: v })]
  const HOST = 'talos-link:relay.example.com'
  const CONN = 'cn_abcdefghijklmnopqrstuv'

  describe('card.code is a transient frame from the Mac to the app that approved the card', () => {
    it('a refusal says where, and never carries the code', () => {
      const f = { ...good(), code: `${HOST}/${CONN}/short` }
      const r = parseFrame(f)
      expect(r.ok).toBe(false)
      expect(JSON.stringify(r)).not.toContain('relay.example.com')
      expect(JSON.stringify(r)).not.toContain(CONN)
    })

    it('is on no durable, consumable, owner, stored or paired list: the relay keeps nothing of it', () => {
      const row = FRAME_TABLE['card.code']
      expect(row).toMatchObject({ durable: false, consume: 'none', signed: null, pairing: 'none', toApps: false })
      expect(row.ephemeral).toBe('card_code')
      expect(DURABLE_FRAME_TYPES).not.toContain('card.code')
      for (const [name, set] of Object.entries(FRAME_SETS)) expect(set.has('card.code'), name).toBe(false)
    })

    it('cannot be posted over HTTP: the Mac sends it on its live socket or not at all', () => {
      expect(protocolRoutes.bridgePost.req.safeParse(good()).success).toBe(false)
    })
  })
})

describe('folders', () => {
  // The folder picker's wire shape (src/folders.ts, `fs.list` and `fs.listing` in frames.ts) and its Mac-shell messages
  // (`pick_folder`, `folder_picked` in native.ts).
  const env = { v: 1, id: '01HZZZZZZZZZZZZZZZZZZZZZZZ', ts: '2026-11-08T10:00:00.000Z' }
  const req = '01HZZZZZZZZZZZZZZZZZZZZZZA'
  const owner = { device_id: 'd_aaaaaaaaaaaaaaaaaaaa', osig: 'A'.repeat(86) }

  describe('fs.list and fs.listing', () => {
    it('takes a path or null, and a hidden flag; nothing else; the signature is required', () => {
      const s = frameSchemas['fs.list']
      const ok = { ...env, type: 'fs.list', request_id: req, path: '/Users/alex/Projects', hidden: false, ...owner }
      expect(s.safeParse(ok).success).toBe(true)
      expect(s.safeParse({ ...ok, path: null }).success).toBe(true)
      expect(s.safeParse({ ...ok, extra: 1 }).success).toBe(false)
      expect(s.safeParse({ ...ok, hidden: 'yes' }).success).toBe(false)
      expect(s.safeParse({ ...ok, path: 'x'.repeat(600) }).success).toBe(false)
      const { osig: _o, ...unsigned } = ok
      expect(s.safeParse(unsigned).success).toBe(false)
    })

    it('an answer carries names only: an entry with any other field is refused, and the list is capped', () => {
      const s = frameSchemas['fs.listing']
      const ok = {
        ...env,
        type: 'fs.listing',
        request_id: req,
        home: '/Users/alex',
        path: '/Users/alex',
        parent: null,
        entries: [{ name: 'Projects' }],
        more: 0,
      }
      expect(s.safeParse(ok).success).toBe(true)
      expect(s.safeParse({ ...ok, agent_dir: '/Users/alex/agent' }).success).toBe(true)
      expect(s.safeParse({ ...ok, entries: [{ name: 'Projects', size: 4 }] }).success).toBe(false)
      expect(s.safeParse({ ...ok, entries: [{ name: '' }] }).success).toBe(false)
      expect(
        s.safeParse({ ...ok, entries: Array.from({ length: FOLDER_LIST_MAX + 1 }, (_, i) => ({ name: `d${i}` })) })
          .success,
      ).toBe(false)
    })
  })
})

describe('files sent', () => {
  // files.sent / files.sent_list (frames-files-sent.ts): the Files sheet's list of files sent in Talos.
  describe('sentFileType: the chip a file is under', () => {
    const f = (kind: string, mime: string, name: string) => sentFileType({ kind, mime, name })
    it('pages: HTML by kind, MIME type or name', () => {
      expect(f('html', 'text/html', 'report.html')).toBe('pages')
      expect(f('file', 'application/octet-stream', 'report.htm')).toBe('pages')
    })
    it('docs: Markdown, PDF and plain text, by MIME type or name', () => {
      expect(f('file', 'text/markdown', 'notes')).toBe('docs')
      expect(f('file', 'application/octet-stream', 'notes.MD')).toBe('docs')
      expect(f('file', 'application/pdf', 'a.pdf')).toBe('docs')
      expect(f('file', 'text/plain; charset=utf-8', 'a.txt')).toBe('docs')
    })
    it('audio and images', () => {
      expect(f('audio', 'audio/mpeg', 'a.mp3')).toBe('audio')
      expect(f('file', 'audio/ogg', 'a.ogg')).toBe('audio')
      expect(f('image', 'image/png', 'a.png')).toBe('images')
    })
  })
})

describe('file type', () => {
  describe('file types for uploads', () => {
    it('the allowlist has the media and text types and not HTML, SVG or scripts', () => {
      for (const t of ['text/plain', 'text/vtt', 'application/pdf', 'image/png', 'audio/webm', 'video/mp4'])
        expect(fileTypeAllowed(t), t).toBe(true)
      for (const t of [
        'text/html',
        'image/svg+xml',
        'text/xml',
        'application/xml',
        'application/x-sh',
        'text/javascript',
        '',
      ])
        expect(fileTypeAllowed(t), t).toBe(false)
    })
    it('keeps a declared text type only over text bytes', () => {
      expect(storedMime('text/vtt', 'text/plain')).toBe('text/vtt')
      expect(storedMime('text/vtt', 'text/html')).toBe('text/html')
      expect(storedMime('text/plain', 'application/octet-stream')).toBe('application/octet-stream')
      expect(storedMime(null, 'text/plain')).toBe('text/plain')
    })
  })
})

it('tells a frame from a newer peer (an update note) from a broken one (dropped)', () => {
  const load = (n: string) =>
    JSON.parse(readFileSync(join(import.meta.dirname, `../fixtures/frames/${n}.json`), 'utf8')) as Record<
      string,
      unknown
    >
  const reply = load('reply') as Record<string, unknown> & { message: Record<string, unknown> }
  const kind = (f: unknown, d: 'relay_to_app' | 'app_to_relay' = 'relay_to_app') => classifyUnparsed(f, d).kind
  expect(kind({ ...reply, v: 2 })).toBe('newer_shape')
  expect(kind({ ...load('app.request'), method: 'ui/brand_new' }, 'app_to_relay')).toBe('newer_shape')
  for (const f of [null, [1], { type: 5 }, { type: '<script>' }, { ...reply, v: null }])
    expect(kind(f), JSON.stringify(f)?.slice(0, 60)).toBe('broken')
  expect(kind({ ...reply, message: { ...reply.message, kind: 7 } })).toBe('broken')
})

describe('a control that does not say what it is for is refused', () => {
  it('a Stop needs its turn, a command its name and where it comes from', () => {
    const env = { v: 1, id: '01JBF3V7Q8K2M4N6P8R0S2T4C0', ts: '2026-11-12T00:00:00.000Z' }
    const signed = { device_id: `d_${'a'.repeat(20)}`, osig: 'A'.repeat(86) }
    const base = {
      ...env,
      ...signed,
      type: 'session.control',
      control_id: '01JBF3V7Q8K2M4N6P8R0S2T4C1',
      thread_id: 'general',
    }
    const takes = (over: object) => SessionControlFrame.safeParse({ ...base, ...over }).success
    expect(takes({ action: 'stop', turn_id: 't1' })).toBe(true)
    expect(takes({ action: 'stop' })).toBe(false)
    expect(takes({ action: 'command', command: 'context', source: 'builtin' })).toBe(true)
    expect(takes({ action: 'command', command: 'deploy', source: 'plugin' })).toBe(false)
    expect(takes({ action: 'command', command: 'context' })).toBe(false)
    expect(takes({ action: 'command', source: 'builtin' })).toBe(false)
    expect(takes({ action: 'compact', command: 'context' })).toBe(false)
  })
})
