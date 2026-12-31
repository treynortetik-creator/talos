// gate-reads: packages/protocol/fixtures/frames/*
import { describe, expect, it, test } from 'vitest'
import {
  classifyUnparsed,
  EVENTS,
  eventInfo,
  FOLDER_LIST_MAX,
  FRAME_TABLE,
  fileTypeAllowed,
  frameSchemas,
  looksSigned,
  parseFrame,
  routes as protocolRoutes,
  ReadyFrame,
  SIGNED_FRAME_TYPES,
  signedTypesInSchemas,
  storedMime,
} from '../src/index.ts'
import { ReadinessReport } from '../src/readiness.ts'
import { loadFixtures } from './helpers.ts'

const fixtures = loadFixtures()

describe('error code tolerant', () => {
  const CARRIERS = [
    ['error', 'relay_to_app'],
    ['error', 'bridge_to_relay'],
    ['session.control.result', 'bridge_to_relay'],
    ['agent.recover.result', 'bridge_to_relay'],
  ] as const

  describe('an error code this build does not know', () => {
    for (const [type, direction] of CARRIERS) {
      it(`${type} (${direction}) still arrives, as 'internal', with its words`, () => {
        const raw = { ...fixtures[type], code: 'from_a_newer_mac' }
        const r = parseFrame(raw, { direction })
        expect(r.ok).toBe(true)
        if (!r.ok || !('code' in r.frame)) throw new Error('not parsed')
        expect(r.frame.code).toBe('internal')
        const words = type === 'error' ? 'message' : 'text'
        expect((r.frame as Record<string, unknown>)[words]).toBe(fixtures[type][words])
      })
    }
  })
})

describe('newer peer', () => {
  // What a frame that did not parse says about itself: a newer peer's frame, or just a broken one. Real frames come from the
  // golden fixtures; the "newer" ones are those same frames with the one change a later build would make.
  const replyFixture = () => structuredClone(fixtures.reply) as Record<string, unknown>

  const dir = 'relay_to_app' as const

  describe('classifyUnparsed', () => {
    it('a field this build does not list on a strict (owner-signed) frame is a newer peer', () => {
      const f = { ...(fixtures.message as Record<string, unknown>), shiny_new_field: 1 }
      expect(parseFrame(f, { direction: 'app_to_relay' }).ok).toBe(false)
      expect(classifyUnparsed(f, 'app_to_relay')).toEqual({ kind: 'newer_shape', type: 'message' })
    })

    it('a known type with a missing or wrong-typed field is broken, not newer', () => {
      const { message: _m, ...noMessage } = replyFixture() as Record<string, unknown>
      expect(classifyUnparsed(noMessage, dir)).toEqual({ kind: 'broken' })
      expect(classifyUnparsed({ ...replyFixture(), id: 12 }, dir)).toEqual({ kind: 'broken' })
    })
  })

  describe('signed frames', () => {
    it('the table lists all signed schemas and looksSigned catches unknown types with signatures', () => {
      expect(SIGNED_FRAME_TYPES).toEqual(signedTypesInSchemas())
      expect(looksSigned({ type: 'future.owner.thing', osig: 'x' })).toBe(true)
      expect(looksSigned({ type: 'future.owner.thing', owner_sig: 'x' })).toBe(true)
      expect(looksSigned({ type: 'hologram.show' })).toBe(false)
      expect(looksSigned(null)).toBe(false)
    })
  })
})

describe('ready tolerant', () => {
  // Protocol audit O2: one element an older app cannot read inside `ready` (a thread kind or notify mode it does not know, a status state, a key a newer Mac added to the
  // strict session state) must cost that element, never the whole frame. A `ready` that does not parse never arrives, and the app sits on "connecting" for good.
  const ready = fixtures.ready as { threads: { id: string }[] }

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
  })
})

describe('events', () => {
  // The one registry of named events. Names, payload shapes and the moved constants.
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

describe('thread id names', () => {
  // A thread id is used as an object key in the app and the relay. A name that every object already has (`constructor`) makes `messages[id]` find a function, not "nothing
  // yet". NEW ids avoid such names; ids already stored still parse, or a config.json written before the rule would stop the bridge and a ready frame would fail as a whole.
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
})

describe('card code frame', () => {
  // `card.code` (feature card-code/1): the one-time pairing code of a `peer link` card, sent once by the Mac to the app socket that
  // approved the card. It is a transient frame: never durable, consumed or stamped, and its schema is strict with no defaults, so a frame
  // that parses is exactly what was sent. MUST_REJECT lists the bodies it refuses; the control is the same frame without the fault.
  const good = () => structuredClone(fixtures['card.code']) as Record<string, unknown>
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

    it('does not store or broadcast the pairing code', () => {
      expect(FRAME_TABLE['card.code']).toMatchObject({
        durable: false,
        consume: 'none',
        toApps: false,
        ephemeral: 'card_code',
      })
    })
    it('cannot be posted over HTTP: the Mac sends it on its live socket or not at all', () => {
      expect(protocolRoutes.bridgePost.req.safeParse(good()).success).toBe(false)
    })
  })
})

describe('folders', () => {
  // The folder picker's wire shape (src/folders.ts, `fs.list` and `fs.listing` in frames.ts) and its Mac-shell messages (`pick_folder`, `folder_picked` in native.ts).
  const env = { v: 1, id: '01HZZZZZZZZZZZZZZZZZZZZZZZ', ts: '2026-11-08T10:00:00.000Z' }
  const req = '01HZZZZZZZZZZZZZZZZZZZZZZA'

  describe('fs.list and fs.listing', () => {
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
