// The shared wake piece (main-wake/): one entry point that tells Main something once, and keeps it until Main's channel has taken
// it. It is the only place that decides "already told": a bug report and a failed job both go through it.
import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { nullLogger } from '../src/log.ts'
import { MAIN_WAKE_MAX_TRIES, MainWake } from '../src/main-wake/service.ts'
import { bugReportNotification, type Notification } from '../src/notify.ts'

const THREAD = { id: 'inbox', name: 'Inbox' }
const note = (id = 'bug-1'): Notification =>
  bugReportNotification({
    thread: THREAD,
    reportId: 'abc123abc123',
    summary: 'the thread says working',
    ts: '2026-11-24T10:00:00.000Z',
    id,
  })

function make(over: { emit?: (n: Notification) => Promise<void>; db?: Database; closing?: () => boolean } = {}) {
  const db = over.db ?? new Database(':memory:')
  const sent: Notification[] = []
  let t = Date.parse('2026-11-24T10:00:00.000Z')
  const wake = new MainWake({
    db,
    now: () => t,
    emit: over.emit ?? (async (n) => void sent.push(n)),
    log: nullLogger,
    closing: over.closing ?? (() => false),
  })
  return {
    db,
    wake,
    sent,
    advance: (ms: number) => {
      t += ms
    },
  }
}

describe('MainWake.fire', () => {
  test('tells Main once, and the same key again sends nothing', async () => {
    const { wake, sent } = make()
    expect(await wake.fire('bug:abc', note())).toBe('sent')
    expect(await wake.fire('bug:abc', note('bug-2'))).toBe('duplicate')
    expect(sent).toHaveLength(1)
    expect(sent[0]?.meta.kind).toBe('bug_report')
    expect(sent[0]?.content).toContain('abc123abc123')
  })

  test('an emit that throws keeps the wake, and the next tick sends it once', async () => {
    let fail = true
    const sent: Notification[] = []
    const { wake } = make({
      emit: async (n) => {
        if (fail) throw new Error('channel down')
        sent.push(n)
      },
    })
    expect(await wake.fire('bug:abc', note())).toBe('kept')
    expect(sent).toHaveLength(0)
    fail = false
    expect(await wake.tick()).toBe(1)
    expect(await wake.tick()).toBe(0)
    expect(sent).toHaveLength(1)
    expect(await wake.fire('bug:abc', note())).toBe('duplicate')
  })

  test('a restart: a new MainWake on the same database sends what the old one never delivered, and not what it did', async () => {
    const db = new Database(':memory:')
    const first = make({
      db,
      emit: async () => {
        throw new Error('stopped')
      },
    })
    await first.wake.fire('bug:lost', note('1'))
    const ok = make({ db })
    await ok.wake.fire('bug:done', note('2'))
    expect(ok.sent).toHaveLength(1) // 'done' went out; 'lost' is still waiting
    const second = make({ db })
    expect(await second.wake.tick()).toBe(1)
    expect(second.sent.map((n) => n.meta.message_id)).toEqual(['1'])
    expect(await second.wake.fire('bug:done', note('2'))).toBe('duplicate')
  })
})

describe('a wake that is given up', () => {
  test('is handed to onGiveUp once, with its key and words, and nothing after', async () => {
    const db = new Database(':memory:')
    const gone: Array<{ key: string; n: Notification }> = []
    const wake = new MainWake({
      db,
      now: () => Date.parse('2026-11-24T10:00:00.000Z'),
      emit: async () => {
        throw new Error('down')
      },
      log: nullLogger,
      closing: () => false,
      onGiveUp: (key, n) => void gone.push({ key, n }),
    })
    await wake.fire('bug:abc', note())
    for (let i = 0; i < MAIN_WAKE_MAX_TRIES + 3; i++) await wake.tick()
    expect(gone).toHaveLength(1)
    expect(gone[0]?.key).toBe('bug:abc')
    expect(gone[0]?.n.meta.report_id).toBe('abc123abc123')
  })
})
