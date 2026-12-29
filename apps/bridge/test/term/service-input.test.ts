import { Database } from 'bun:sqlite'
import { beforeEach, describe, expect, test } from 'bun:test'
import { b64urlEncode } from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
import { TermAudit } from '../../src/term/audit.ts'
import { TermService } from '../../src/term/service.ts'
import { fakeOpener } from './fake-source.ts'

const DEV = 'd_aaaaaaaaaaaaaaaaaaaa'
let k = 0
const termId = () => `tm_01HXTEST${String(++k).padStart(15, '0')}`
const enc = new TextEncoder()
const b64 = (s: string | number[]) => b64urlEncode(typeof s === 'string' ? enc.encode(s) : Uint8Array.from(s))

type Write = { session: string; paneId: string; text: string }
let writes: Write[]
let gate: Promise<void> | null
let svc: TermService
beforeEach(() => {
  writes = []
  gate = null
  svc = new TermService({
    clock: fakeClock(),
    log: { debug() {}, info() {}, warn() {}, error() {}, security() {} },
    send: () => true,
    openSource: fakeOpener().open,
    audit: new TermAudit(new Database(':memory:')),
    sessionOf: (t) => (t === 'main' ? 'agent' : `t-${t}`),
    writeKeys: async (session, paneId, bytes) => {
      if (gate) await gate
      writes.push({ session, paneId, text: new TextDecoder().decode(bytes) })
      return true
    },
  })
})
async function opened(tier: 'view' | 'type' = 'type', device = DEV, target = 'main') {
  const id = termId()
  await svc.open({ term_id: id, target, tier }, device)
  return id
}
const frame = (id: string, n: number, text: string | number[]) => ({ term_id: id, n, bytes_b64: b64(text) })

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
