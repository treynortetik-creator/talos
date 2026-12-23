// `wake_me` time and note handling (docs/OPTION-C.md "Wake me"): the asked time across midnight and both DST changes, rounding
// up to the minute (never early), and a hostile note made one visible line.
import { describe, expect, test } from 'bun:test'
import { cleanNote } from '../src/wake-me/service.ts'
import { askedInstant, instantsOf, wallOf } from '../src/wake-me/time.ts'

const NY = 'America/New_York'
const TOKYO = 'Asia/Tokyo'
const at = (iso: string) => Date.parse(iso)

describe('the asked instant', () => {
  test('in_minutes counts from now and rounds up to the next minute, across midnight', () => {
    const now = at('2026-10-05T03:59:30Z') // 23:59:30 EDT on the 4th
    const r = askedInstant({ inMinutes: 1 }, now, NY)
    expect(r).toEqual({ ok: true, ms: at('2026-10-05T04:01:00Z') })
    if (r.ok) expect(wallOf(r.ms, NY)).toBe('2026-10-05T00:01')
  })

  test('a local time is read in the scheduler zone; an offset or Z is an instant', () => {
    expect(askedInstant({ at: '2026-10-05T08:00' }, 0, NY)).toEqual({ ok: true, ms: at('2026-10-05T12:00:00Z') })
    expect(askedInstant({ at: '2026-10-05T08:00' }, 0, TOKYO)).toEqual({ ok: true, ms: at('2026-10-04T23:00:00Z') })
    expect(askedInstant({ at: '2026-10-05T08:00-07:00' }, 0, NY)).toEqual({ ok: true, ms: at('2026-10-05T15:00:00Z') })
    expect(askedInstant({ at: '2026-10-05T15:00:20Z' }, 0, NY)).toEqual({ ok: true, ms: at('2026-10-05T15:01:00Z') })
    expect(askedInstant({ at: '2026-10-05T08:00:01' }, 0, NY)).toEqual({ ok: true, ms: at('2026-10-05T12:01:00Z') })
  })

  test('spring forward: a time the clocks skip is refused in words', () => {
    expect(instantsOf('2026-03-08T02:30', NY)).toEqual([])
    const r = askedInstant({ at: '2026-03-08T02:30' }, 0, NY)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('does not happen in America/New_York')
  })
})

describe('the note', () => {
  test('one visible line: newlines and tabs become spaces, hidden and bidi characters are shown as escapes', () => {
    const r = cleanNote(`Check\nthe\tbuild${String.fromCodePoint(0x202e)}evil${String.fromCodePoint(0x200b)}`)
    expect(r).toEqual({ ok: true, note: 'Check the build⟦U+202E⟧evil⟦U+200B⟧' })
  })
})
