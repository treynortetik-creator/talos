// Typing into a pane through the Mac's terminal service (src/term/service.ts, piece 2). Input is AT MOST ONCE: a frame is written
// only when the view is open and of tier 'type', the signer is the device that opened it, and n is exactly the last written + 1.
// A duplicate, a gap, a wrong device and a T1 view write NOTHING. The pane and the writer are made up here (the real tmux is in
// tmux-real.test.ts); time is the fake clock.
import { Database } from 'bun:sqlite'
import { beforeEach, describe, expect, test } from 'bun:test'
import { b64urlEncode, type Frame } from '@talos-app/protocol'
import { type FakeClock, fakeClock } from '@talos-app/testkit'
import { TermAudit } from '../../src/term/audit.ts'
import { TermService } from '../../src/term/service.ts'
import { fakeOpener } from './fake-source.ts'

const DEV = 'd_aaaaaaaaaaaaaaaaaaaa'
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
async function opened(tier: 'view' | 'type' = 'type', device = DEV, target = 'main') {
  const id = termId()
  await svc.open({ term_id: id, target, tier }, device)
  await tick()
  return id
}
const frame = (id: string, n: number, text: string | number[]) => ({ term_id: id, n, bytes_b64: b64(text) })

describe('a type view', () => {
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
  test("a thread's view types into that thread's own session", async () => {
    const id = await opened('type', DEV, 'release_notes')
    await svc.input(frame(id, 1, 'x'), DEV)
    expect(writes[0]?.session).toBe('t-release_notes')
  })
})

describe('at most once: nothing that is not the next n is written', () => {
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
