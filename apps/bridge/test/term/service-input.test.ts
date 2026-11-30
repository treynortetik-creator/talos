// Typing into a pane through the Mac's terminal service (src/term/service.ts, piece 2). Input is AT MOST ONCE: a frame is written
// only when the view is open and of tier 'type', the signer is the device that opened it, and n is exactly the last written + 1.
// A duplicate, a gap, a wrong device and a T1 view write NOTHING. The pane and the writer are made up here (the real tmux is in
// tmux-real.test.ts); time is the fake clock.
import { Database } from 'bun:sqlite'
import { beforeEach, describe, expect, test } from 'bun:test'
import { b64urlEncode, type Frame, TERM_IDLE_S } from '@talos-app/protocol'
import { type FakeClock, fakeClock } from '@talos-app/testkit'
import { TermAudit } from '../../src/term/audit.ts'
import { TermService } from '../../src/term/service.ts'
import { fakeOpener } from './fake-source.ts'

const DEV = 'd_aaaaaaaaaaaaaaaaaaaa'
const OTHER = 'd_bbbbbbbbbbbbbbbbbbbb'
let k = 0
const termId = () => `tm_01HXTEST${String(++k).padStart(15, '0')}`
const enc = new TextEncoder()
const b64 = (s: string | number[]) => b64urlEncode(typeof s === 'string' ? enc.encode(s) : Uint8Array.from(s))

type Out = Record<string, unknown> & { type: string }
type Write = { session: string; paneId: string; text: string }
let clock: FakeClock
let sent: Out[]
let db: Database
let writes: Write[]
let writeOk: boolean
let gate: Promise<void> | null
let opener: ReturnType<typeof fakeOpener>
let svc: TermService
let logged: string[]
let marks: Array<{ session: string; at: number }>
let cleared: string[]

const make = (over: Partial<ConstructorParameters<typeof TermService>[0]> = {}) => {
  opener = fakeOpener()
  return new TermService({
    clock,
    log: {
      debug() {},
      info() {},
      warn: (m: string) => void logged.push(m),
      error: (m: string) => void logged.push(m),
      security: (m: string) => void logged.push(m),
    },
    send: (f: Frame) => (sent.push(f as unknown as Out), true),
    openSource: opener.open,
    audit: new TermAudit(db),
    sessionOf: (t) => (t === 'main' ? 'agent' : `t-${t}`),
    writeKeys: async (session, paneId, bytes) => {
      if (gate) await gate
      if (!writeOk) return false
      writes.push({ session, paneId, text: new TextDecoder().decode(bytes) })
      return true
    },
    noteTyping: (session, at) => void marks.push({ session, at }),
    clearTyping: (session) => void cleared.push(session),
    ...over,
  })
}
beforeEach(() => {
  clock = fakeClock()
  sent = []
  writes = []
  logged = []
  marks = []
  cleared = []
  writeOk = true
  gate = null
  db = new Database(':memory:')
  svc = make()
})
const tick = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve()
}
const acks = (from = 0) => sent.slice(from).filter((f) => f.type === 'term.input_ack')
async function opened(tier: 'view' | 'type' = 'type', device = DEV, target = 'main') {
  const id = termId()
  await svc.open({ term_id: id, target, tier }, device)
  await tick()
  return id
}
const frame = (id: string, n: number, text: string | number[]) => ({ term_id: id, n, bytes_b64: b64(text) })

describe('a type view', () => {
  test('term.opened says tier type, and the audit row says so too', async () => {
    const id = await opened('type')
    expect(sent.find((f) => f.type === 'term.opened')).toMatchObject({ term_id: id, tier: 'type' })
    expect(new TermAudit(db).rows()[0]).toMatchObject({ term_id: id, tier: 'type', device_id: DEV })
  })

  test('a view opened as view still says tier view', async () => {
    await opened('view')
    expect(sent.find((f) => f.type === 'term.opened')).toMatchObject({ tier: 'view' })
  })

  test('without a writer the Mac cannot type: a type open is closed unsupported, a view open still works', async () => {
    svc = make({ writeKeys: undefined, noteTyping: undefined })
    expect(svc.canType).toBe(false)
    const id = termId()
    await svc.open({ term_id: id, target: 'main', tier: 'type' }, DEV)
    expect(sent.at(-1)).toMatchObject({ type: 'term.closed', term_id: id, why: 'unsupported' })
    expect(svc.viewCount()).toBe(0)
    await svc.open({ term_id: termId(), target: 'main', tier: 'view' }, DEV)
    await tick()
    expect(svc.viewCount()).toBe(1)
  })
})

describe("input is written once, in order, to the view's own pane", () => {
  test('n = 1, 2, 3 are written in order, each acked with its n', async () => {
    const id = await opened()
    for (const [n, text] of [
      [1, 'ls'],
      [2, ' -l'],
      [3, '\r'],
    ] as const)
      await svc.input(frame(id, n, text), DEV)
    expect(writes.map((w) => w.text)).toEqual(['ls', ' -l', '\r'])
    expect(writes[0]).toMatchObject({ session: 'agent', paneId: '%0' })
    expect(acks().map((f) => f.n)).toEqual([1, 2, 3])
  })

  test("a thread's view types into that thread's own session", async () => {
    const id = await opened('type', DEV, 'release_notes')
    await svc.input(frame(id, 1, 'x'), DEV)
    expect(writes[0]?.session).toBe('t-release_notes')
  })

  test('raw bytes pass through whole: control bytes, escape sequences and a split UTF-8 character', async () => {
    const id = await opened()
    await svc.input(frame(id, 1, [0x1b, 0x5b, 0x41, 0x03, 0x00, 0xe2, 0x82]), DEV) // Up, ^C, NUL, half a euro sign
    const w = writes[0] as Write
    expect([...enc.encode(w.text)].length).toBeGreaterThan(0)
    expect(acks().at(-1)?.n).toBe(1)
  })

  test('two inputs that arrive together are written in n order, one after the other, never at the same time', async () => {
    const id = await opened()
    let release!: () => void
    gate = new Promise<void>((r) => (release = r))
    const a = svc.input(frame(id, 1, 'first'), DEV)
    const b = svc.input(frame(id, 2, 'second'), DEV)
    await tick()
    expect(writes).toEqual([]) // the first is still being written; the second waits behind it
    gate = null
    release()
    await Promise.all([a, b])
    expect(writes.map((w) => w.text)).toEqual(['first', 'second'])
    expect(acks().map((f) => f.n)).toEqual([1, 2])
  })
})

describe('at most once: nothing that is not the next n is written', () => {
  test('a gap writes nothing and answers the last n written', async () => {
    const id = await opened()
    await svc.input(frame(id, 1, 'a'), DEV)
    await svc.input(frame(id, 3, 'c'), DEV)
    expect(writes.map((w) => w.text)).toEqual(['a'])
    expect(acks().map((f) => f.n)).toEqual([1, 1])
    // and the missing one is still the only one that goes next
    await svc.input(frame(id, 2, 'b'), DEV)
    expect(writes.map((w) => w.text)).toEqual(['a', 'b'])
  })

  test('a duplicate n writes nothing, and the same n with other bytes writes nothing either', async () => {
    const id = await opened()
    await svc.input(frame(id, 1, 'a'), DEV)
    await svc.input(frame(id, 1, 'a'), DEV)
    await svc.input(frame(id, 1, 'DIFFERENT'), DEV)
    await svc.input(frame(id, 0, 'zero'), DEV)
    expect(writes.map((w) => w.text)).toEqual(['a'])
    expect(acks().map((f) => f.n)).toEqual([1, 1, 1, 1])
  })

  test('the very first frame must be n = 1: n = 2 first writes nothing and acks 0', async () => {
    const id = await opened()
    await svc.input(frame(id, 2, 'b'), DEV)
    expect(writes).toEqual([])
    expect(acks().map((f) => f.n)).toEqual([0])
  })

  test('the same n twice at once is written once', async () => {
    const id = await opened()
    let release!: () => void
    gate = new Promise<void>((r) => (release = r))
    const a = svc.input(frame(id, 1, 'once'), DEV)
    const b = svc.input(frame(id, 1, 'once'), DEV)
    gate = null
    release()
    await Promise.all([a, b])
    expect(writes.map((w) => w.text)).toEqual(['once'])
  })

  test("a refused refusal still answers: the page learns where the Mac is, in the Mac's own count", async () => {
    const id = await opened()
    await svc.input(frame(id, 1, 'a'), DEV)
    await svc.input(frame(id, 1, 'a'), DEV)
    expect(acks().at(-1)).toMatchObject({ term_id: id, n: 1 })
  })

  test('answering a refusal at once for a stale frame is the same: refusedInput acks the last n', async () => {
    const id = await opened()
    await svc.input(frame(id, 1, 'a'), DEV)
    svc.refusedInput(id, DEV)
    await tick()
    expect(acks().at(-1)?.n).toBe(1)
    svc.refusedInput(id, OTHER) // another device learns nothing
    await tick()
    expect(acks().length).toBe(2)
  })
})

describe('who and what may type', () => {
  test('a wrong device writes nothing and is told nothing', async () => {
    const id = await opened()
    await svc.input(frame(id, 1, 'a'), OTHER)
    expect(writes).toEqual([])
    expect(acks()).toEqual([])
    expect(logged.some((m) => /another device/.test(m))).toBe(true)
    await svc.input(frame(id, 1, 'a'), DEV) // the owner's n = 1 is still free: the stranger spent nothing
    expect(writes.map((w) => w.text)).toEqual(['a'])
  })

  test('a T1 view refuses input: nothing is written', async () => {
    const id = await opened('view')
    await svc.input(frame(id, 1, 'a'), DEV)
    expect(writes).toEqual([])
    expect(logged.some((m) => /not a typing view|does not take typing/.test(m))).toBe(true)
  })

  test('an id that is not open, a closed view and a view that is still starting write nothing', async () => {
    await svc.input(frame(termId(), 1, 'a'), DEV)
    const id = await opened()
    svc.close(id, DEV)
    await svc.input(frame(id, 1, 'a'), DEV)
    const early = termId()
    const p = svc.open({ term_id: early, target: 'main', tier: 'type' }, DEV)
    await svc.input(frame(early, 1, 'a'), DEV) // the control client is still starting
    await p
    expect(writes).toEqual([])
  })

  test('a Mac restart closes every view, and an old input then finds no session', async () => {
    const id = await opened()
    await svc.input(frame(id, 1, 'a'), DEV)
    svc.stopAll()
    await svc.input(frame(id, 2, 'b'), DEV)
    expect(writes.map((w) => w.text)).toEqual(['a'])
    // a new service (the restart) knows no term_id at all
    const fresh = make()
    await fresh.input(frame(id, 1, 'a'), DEV)
    expect(writes.map((w) => w.text)).toEqual(['a'])
  })

  test('a revoked device cannot type: its view is closed', async () => {
    const id = await opened()
    svc.endDevice(DEV)
    await svc.input(frame(id, 1, 'a'), DEV)
    expect(writes).toEqual([])
  })
})

describe('a write that fails', () => {
  test('is never acked and never retried: the view closes, and nothing more is written', async () => {
    const id = await opened()
    writeOk = false
    await svc.input(frame(id, 1, 'a'), DEV)
    expect(acks()).toEqual([])
    expect(sent.at(-1)).toMatchObject({ type: 'term.closed', term_id: id, why: 'input_failed' })
    writeOk = true
    await svc.input(frame(id, 1, 'a'), DEV)
    await svc.input(frame(id, 2, 'b'), DEV)
    expect(writes).toEqual([])
    expect(svc.viewCount()).toBe(0)
  })
})

describe('time, idle and the owner at the keyboard', () => {
  test('typing is the page speaking: it moves the idle time on', async () => {
    const id = await opened()
    clock.advance((TERM_IDLE_S - 10) * 1000)
    await svc.input(frame(id, 1, 'a'), DEV)
    clock.advance(20_000) // past the original idle time
    expect(svc.viewCount()).toBe(1)
    clock.advance(TERM_IDLE_S * 1000)
    expect(svc.viewCount()).toBe(0)
  })

  test('typing is noted as the owner at the keyboard, at most once every 5 seconds, per session', async () => {
    const id = await opened()
    await svc.input(frame(id, 1, 'a'), DEV)
    await svc.input(frame(id, 2, 'b'), DEV)
    expect(marks.length).toBe(1)
    expect(marks[0]?.session).toBe('agent')
    clock.advance(5001)
    await svc.input(frame(id, 3, 'c'), DEV)
    expect(marks.length).toBe(2)
  })

  test('the mark is cleared when the LAST type view of a session closes, not before, and a view-only close clears nothing', async () => {
    const a = await opened('type')
    const b = await opened('type')
    const v = await opened('view')
    await svc.input(frame(a, 1, 'x'), DEV)
    svc.close(v, DEV)
    expect(cleared).toEqual([])
    svc.close(a, DEV)
    expect(cleared).toEqual([]) // another type view of that session is still open
    svc.close(b, DEV)
    expect(cleared).toEqual(['agent'])
    // typing again after that is noted afresh (the 5 s hold-off is reset with the mark)
    const c = await opened('type')
    await svc.input(frame(c, 1, 'y'), DEV)
    expect(marks.length).toBe(2)
  })

  test('watching alone is not noted: a T1 view never marks', async () => {
    await opened('view')
    clock.advance(60_000)
    expect(marks).toEqual([])
  })
})

describe('what the audit keeps: counts, never content', () => {
  test('bytes and frames typed are counted in the row; the canary is nowhere in the database', async () => {
    const id = await opened()
    const canary = 'canary-5d19e0a7'
    await svc.input(frame(id, 1, canary), DEV)
    await svc.input(frame(id, 2, '\r'), DEV)
    await svc.input(frame(id, 2, 'dup'), DEV)
    svc.close(id, DEV)
    const row = new TermAudit(db).rows()[0]
    expect(row).toMatchObject({ bytes_in: canary.length + 1, frames_in: 2, why: 'closed' })
    const everything = JSON.stringify(db.query('SELECT * FROM term_audit').all())
    expect(everything).not.toContain(canary)
    expect(everything).not.toContain(b64(canary))
    expect(JSON.stringify(logged)).not.toContain(canary)
    expect(JSON.stringify(sent)).not.toContain(canary) // nor in anything the Mac sent
  })
})

describe('the audit table made by piece 1 gains the input counts', () => {
  test('an old table with rows is migrated in place, and the old rows read as zero typed', () => {
    const old = new Database(':memory:')
    old.exec(`CREATE TABLE term_audit (term_id TEXT PRIMARY KEY, tier TEXT NOT NULL, device_id TEXT NOT NULL, target TEXT NOT NULL,
      opened_at INTEGER NOT NULL, closed_at INTEGER, why TEXT, bytes_out INTEGER NOT NULL DEFAULT 0, frames_out INTEGER NOT NULL DEFAULT 0)`)
    old.exec(
      "INSERT INTO term_audit (term_id, tier, device_id, target, opened_at) VALUES ('tm_old', 'view', 'd_x', 'main', 5)",
    )
    const a = new TermAudit(old)
    expect(a.rows()[0]).toMatchObject({ term_id: 'tm_old', bytes_in: 0, frames_in: 0 })
    new TermAudit(old) // opening it again changes nothing
    a.close('tm_old', 9, 'closed', 1, 1, 7, 2)
    expect(a.rows()[0]).toMatchObject({ bytes_in: 7, frames_in: 2 })
  })
})

describe('an ack never says more than has been written (a slow write, a duplicate on the way)', () => {
  test("a duplicate of the frame being written is never answered during the write, and not again after it: the write's own ack says it", async () => {
    const id = await opened()
    let release!: () => void
    gate = new Promise<void>((r) => (release = r))
    const first = svc.input(frame(id, 1, 'y'), DEV)
    await tick()
    svc.refusedInput(id, DEV) // what the seen-id check does with the second copy
    const gap = svc.input(frame(id, 3, 'gap'), DEV) // and a gap
    await tick()
    expect(acks()).toEqual([]) // nothing is acked while the write is pending: the page must not read "refused" for a key that lands
    gate = null
    release()
    await Promise.all([first, gap])
    await tick()
    expect(writes.map((w) => w.text)).toEqual(['y'])
    expect(acks().map((f) => f.n)).toEqual([1]) // the write's own ack; the two answers that waited are redundant and not sent
  })

  test('a failed write sends no ack at all, not even to a refusal that was waiting behind it', async () => {
    const id = await opened()
    let release!: () => void
    gate = new Promise<void>((r) => (release = r))
    writeOk = false
    const first = svc.input(frame(id, 1, 'y'), DEV)
    await tick()
    svc.refusedInput(id, DEV)
    gate = null
    release()
    await first
    await tick()
    expect(acks()).toEqual([])
    expect(sent.at(-1)).toMatchObject({ type: 'term.closed', why: 'input_failed' })
  })
})
