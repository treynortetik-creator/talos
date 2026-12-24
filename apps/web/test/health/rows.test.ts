// The pure part of the Health screen: status -> rows, notes and banner (docs/V2-FEATURES.md V2.5).
import { DISK_LOW_BYTES, DISK_RECOVERED_BYTES } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { bannerFor, healthRows, typingRows } from '../../src/features/health/rows.ts'
import { statusOf } from './status.ts'

const quiet = (on: boolean) => on

describe('bannerFor', () => {
  it('mod_quiet always; bridge_offline only outside the quiet window', () => {
    expect(bannerFor(statusOf({ mac_problems: ['mod_quiet'] }), quiet(true))).toEqual({
      kind: 'mod_quiet',
      text: 'Your agent may have stopped.',
      next: expect.stringContaining('Restart my agent'),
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
})

describe('the server row (#2327)', () => {
  const row = (s: ReturnType<typeof statusOf>) => healthRows(s, { scheduler: undefined }).find((x) => x.id === 'relay')

  it('nearly full: red, and it says what to do; otherwise only since when it runs', () => {
    const full = row(statusOf({ relay_problems: ['storage_full'] }))
    expect(full).toMatchObject({ tone: 'bad', detail: expect.stringContaining('Make its storage bigger') })
    expect(full?.detail).toContain('up since')
    expect(row(statusOf())).toMatchObject({ tone: 'ok', detail: expect.stringMatching(/^up since/) })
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
})

describe('the Claude account row', () => {
  const withAccount = (account: { plan_label: string | null; problem: string | null }) =>
    statusOf({ beat: { ...statusOf().beat!, account } })
  it('shows the sentence, in red, when Talos will not start on the account', () => {
    const sentence = "Talos runs on a Claude Pro or Max subscription. This computer's Claude is using an API key."
    const row = healthRows(withAccount({ plan_label: null, problem: sentence }), { scheduler: undefined }).find(
      (x) => x.id === 'account',
    )
    expect(row).toMatchObject({ tone: 'bad', detail: sentence })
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
})
