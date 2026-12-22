// The pure part of the Health screen: status -> rows, notes and banner (docs/V2-FEATURES.md V2.5).
import { DISK_LOW_BYTES, DISK_RECOVERED_BYTES, HealthBeat, HealthStatus } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { bannerFor, formatFree, healthNotes, healthRows, typingRows } from '../../src/features/health/rows.ts'
import { statusOf } from './status.ts'

const quiet = (on: boolean) => on

describe('healthRows', () => {
  it('has relay, bridge, mod, alerts, and no external check', () => {
    const r = healthRows(statusOf(), { scheduler: undefined })
    expect(r.map((x) => x.id)).toEqual(['relay', 'bridge', 'mod', 'alerts'])
  })
  it('adds the scheduler row when schedules are on: the cached state, or "not checked yet"', () => {
    const on = healthRows(statusOf(), { scheduler: { state: 'ok' } })
    expect(on.find((x) => x.id === 'scheduler')).toMatchObject({ tone: 'ok', detail: 'ok' })
    const cold = healthRows(statusOf(), { scheduler: { state: null } })
    expect(cold.find((x) => x.id === 'scheduler')).toMatchObject({ tone: 'idle', detail: 'not checked yet' })
    const stuck = healthRows(statusOf(), { scheduler: { state: 'stuck' } })
    expect(stuck.find((x) => x.id === 'scheduler')?.tone).toBe('bad')
  })
  it('bridge offline is amber, red after 12 h', () => {
    const base = statusOf({
      bridge: { online: false, last_seen: '2026-10-29T19:00:00.000Z', down_since: '2026-10-29T19:00:00.000Z' },
    })
    expect(healthRows(base, { scheduler: undefined }).find((x) => x.id === 'bridge')?.tone).toBe('warn')
    const old = statusOf({
      bridge: { online: false, last_seen: '2026-10-29T07:00:00.000Z', down_since: '2026-10-29T07:00:00.000Z' },
    })
    expect(healthRows(old, { scheduler: undefined }).find((x) => x.id === 'bridge')?.tone).toBe('bad')
  })
  it('mod: absent is idle, quiet is warn, unknown is idle', () => {
    const tone = (mod: ReturnType<typeof statusOf>['mod']) =>
      healthRows(statusOf({ mod }), { scheduler: undefined }).find((x) => x.id === 'mod')?.tone
    expect(tone({ state: 'absent', last_seen: null, expected: false })).toBe('idle')
    expect(tone({ state: 'quiet', last_seen: '2026-10-29T19:00:00.000Z', expected: true })).toBe('warn')
    expect(tone({ state: 'unknown', last_seen: null, expected: true })).toBe('idle')
  })
})

describe('healthNotes', () => {
  it('lists the two beat notes and nothing else', () => {
    const s = statusOf({
      beat: {
        mod: { state: 'alive', last_seen: null, expected: true },
        tts: false,
        sqlite: { fts5: false },
      },
    })
    expect(healthNotes(s)).toEqual([
      'Voice replies need a TTS command on your Mac',
      "Search is off: this Mac's SQLite has no FTS5",
    ])
    expect(healthNotes(statusOf())).toEqual([])
  })
})

describe('read aloud on a Mac that always has a voice', () => {
  const beat = (tts_engine?: string) => ({
    mod: { state: 'alive' as const, last_seen: null, expected: true },
    tts: true,
    ...(tts_engine ? { tts_engine } : {}),
    sqlite: { fts5: true },
  })
  it('says which voice reads aloud, and has no "needs a TTS command" note', () => {
    for (const [engine, words] of [
      ['command', 'your own voice command'],
      ['local', 'Voice on this Mac'],
      ['say', 'the built-in Mac voice'],
    ] as const) {
      const s = statusOf({ beat: beat(engine) })
      expect(healthRows(s, { scheduler: undefined }).find((x) => x.id === 'voice')?.detail).toBe(words)
      expect(healthNotes(s)).toEqual([])
    }
  })
  it('an older bridge that reports no engine gets no voice row', () => {
    expect(healthRows(statusOf({ beat: beat() }), { scheduler: undefined }).some((x) => x.id === 'voice')).toBe(false)
  })
})

describe('bannerFor', () => {
  it('mod_quiet always; bridge_offline only outside the quiet window', () => {
    expect(bannerFor(statusOf({ mac_problems: ['mod_quiet'] }), quiet(true))).toEqual({
      kind: 'mod_quiet',
      text: 'Your mod stopped reporting.',
      next: expect.stringContaining('Talos mod'),
    })
    expect(bannerFor(statusOf({ mac_problems: ['bridge_offline'] }), quiet(true))).toBeNull()
    expect(bannerFor(statusOf({ mac_problems: ['bridge_offline'] }), quiet(false))?.kind).toBe('bridge_offline')
    expect(bannerFor(statusOf(), quiet(false))).toBeNull()
  })
})

describe('Mac disk row (D11)', () => {
  const GB = 1024 ** 3
  const withFree = (free: number | undefined, over: Partial<ReturnType<typeof statusOf>> = {}) => {
    const base = statusOf(over)
    return statusOf({ ...over, beat: { ...base.beat, ...(free !== undefined ? { disk_free_bytes: free } : {}) } })
  }
  const row = (s: ReturnType<typeof statusOf>) => healthRows(s, { scheduler: undefined }).find((x) => x.id === 'disk')

  it('shows free space: green when comfortable, amber until clearly clear of the line, red below it', () => {
    expect(row(withFree(120 * GB))).toMatchObject({ tone: 'ok', detail: '120.0 GB free' })
    expect(row(withFree(DISK_RECOVERED_BYTES - 1))?.tone).toBe('warn')
    expect(row(withFree(DISK_LOW_BYTES))?.tone).toBe('warn')
    expect(row(withFree(DISK_LOW_BYTES - 1))).toMatchObject({
      tone: 'bad',
      detail: expect.stringContaining('nearly full'),
    })
    expect(row(withFree(0))).toMatchObject({ tone: 'bad', detail: 'nearly full · 0 MB free' })
  })
  it('is absent for an older bridge that does not report it, and while the Mac is offline (an old number is history)', () => {
    expect(row(withFree(undefined))).toBeUndefined()
    expect(row(withFree(1 * GB, { bridge: { online: false, last_seen: null, down_since: null } }))).toBeUndefined()
  })
  it('never rounds a low number up into a comfortable one', () => {
    expect(formatFree(1.99 * GB)).toBe('1.9 GB')
    expect(formatFree(999 * 1024 ** 2)).toBe('999 MB')
  })
  it('an older web client (schema without the field) still parses the new status; the problem enums are unchanged', () => {
    const body = JSON.parse(JSON.stringify(withFree(3 * GB)))
    const OldBeat = HealthBeat.omit({ bridge: true, disk_free_bytes: true }).partial().optional()
    const OldStatus = HealthStatus.extend({ beat: OldBeat })
    expect(OldStatus.parse(body).beat).not.toHaveProperty('disk_free_bytes')
    expect(HealthStatus.parse(body).beat?.disk_free_bytes).toBe(3 * GB)
  })
})

describe('typingRows (the deaf-thread alarm)', () => {
  const nameOf = (id: string) => (id === 'delphi' ? 'Delphi' : id)
  it('one amber row per thread Talos cannot type into, with its minutes and refused tries', () => {
    const r = typingRows(
      [
        { thread_id: 'delphi', state: 'live', deaf: { minutes: 11, refusals_1h: 640 } },
        { thread_id: 'talos', state: 'live' },
      ],
      nameOf,
    )
    expect(r).toHaveLength(1)
    expect(r[0]).toMatchObject({ id: 'typing:delphi', label: 'Delphi', tone: 'warn' })
    expect(r[0]?.detail).toContain('11 min')
    expect(r[0]?.detail).toContain('640 tries refused this hour')
  })
  it('says nothing when the status says nothing (an older Mac, or no thread sessions)', () => {
    expect(typingRows(undefined, nameOf)).toEqual([])
    expect(typingRows([], nameOf)).toEqual([])
  })
  it('one try reads as one try', () => {
    expect(
      typingRows([{ thread_id: 'x', state: 'live', deaf: { minutes: 1, refusals_1h: 1 } }], nameOf)[0]?.detail,
    ).toContain('1 try refused')
  })
})

describe('the Claude account row', () => {
  const withAccount = (account: { plan_label: string | null; problem: string | null }) =>
    statusOf({ beat: { ...statusOf().beat!, account } })
  it('shows the plan label as it is read, "Claude Max Subscription"', () => {
    const row = healthRows(withAccount({ plan_label: 'Claude Max Subscription', problem: null }), {
      scheduler: undefined,
    }).find((x) => x.id === 'account')
    expect(row).toMatchObject({ label: 'Claude account', tone: 'ok', detail: 'Claude Max Subscription' })
  })
  it('shows the sentence, in red, when Talos will not start on the account', () => {
    const sentence = "Talos runs on a Claude Pro or Max subscription. This computer's Claude is using an API key."
    const row = healthRows(withAccount({ plan_label: null, problem: sentence }), { scheduler: undefined }).find(
      (x) => x.id === 'account',
    )
    expect(row).toMatchObject({ tone: 'bad', detail: sentence })
  })
  it('has no row from an older bridge, or while the bridge is offline', () => {
    expect(healthRows(statusOf(), { scheduler: undefined }).some((x) => x.id === 'account')).toBe(false)
    const off = statusOf({
      bridge: { online: false, last_seen: null, down_since: null },
      beat: { ...statusOf().beat!, account: { plan_label: 'Claude Max Subscription', problem: null } },
    })
    expect(healthRows(off, { scheduler: undefined }).some((x) => x.id === 'account')).toBe(false)
  })
})

describe('the Claude install row', () => {
  const withInstall = (claude_install: {
    phase: 'checking' | 'installing' | 'verifying' | 'done' | 'failed'
    reason: string | null
  }) => statusOf({ beat: { ...statusOf().beat!, claude_install } })
  const rowOf = (s: ReturnType<typeof statusOf>, host?: 'mac' | 'windows' | 'linux' | null) =>
    healthRows(s, { scheduler: undefined, ...(host === undefined ? {} : { host }) }).find((x) => x.id === 'claude')
  it.each(['checking', 'installing', 'verifying'] as const)(
    'says "Installing Claude on <computer>…" while it is %s',
    (phase) => {
      expect(rowOf(withInstall({ phase, reason: null }))).toMatchObject({
        label: 'Claude',
        tone: 'warn',
        detail: 'Installing Claude on your Mac…',
      })
      expect(rowOf(withInstall({ phase, reason: null }), null)?.detail).toBe('Installing Claude on your computer…')
      for (const old of ['windows', 'linux'] as const) // an older bridge's host reads as not known
        expect(rowOf(withInstall({ phase, reason: null }), old)?.detail).toBe('Installing Claude on your computer…')
    },
  )
  it('shows the reason in red when it failed', () => {
    const reason = "The installer finished but this computer can't find Claude."
    expect(rowOf(withInstall({ phase: 'failed', reason }))).toMatchObject({ tone: 'bad', detail: reason })
  })
  it('has no row when done, from an older bridge, or while the bridge is offline', () => {
    expect(rowOf(withInstall({ phase: 'done', reason: null }))).toBeUndefined()
    expect(rowOf(statusOf())).toBeUndefined()
    const off = statusOf({
      bridge: { online: false, last_seen: null, down_since: null },
      beat: { ...statusOf().beat!, claude_install: { phase: 'installing', reason: null } },
    })
    expect(rowOf(off)).toBeUndefined()
  })
})
