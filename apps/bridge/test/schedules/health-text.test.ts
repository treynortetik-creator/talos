// Health text that lists job ids ends on whole ids and, for held jobs, says how many (#1755).
import { describe, expect, test } from 'bun:test'
import { cannotRunText, heldJobsText, listIds, unreadableText } from '../../src/schedules/health-text.ts'

const ten = Array.from(
  { length: 10 },
  (_, i) => `weekly-report-for-the-regional-sales-team-number-${i}-with-a-long-name`,
)

describe('heldJobsText', () => {
  test('ten held jobs with long names: the count, whole names, "and N more", within 200', () => {
    const text = heldJobsText(ten)
    expect(text.length).toBeLessThanOrEqual(200)
    expect(text.startsWith('10 jobs changed outside the app and are on hold: ')).toBe(true)
    expect(text).toMatch(/ and \d+ more\.$/)
    const named = text
      .slice('10 jobs changed outside the app and are on hold: '.length)
      .replace(/ and \d+ more\.$/, '')
      .split(', ')
    expect(named.length).toBeGreaterThan(0)
    for (const n of named) expect(ten).toContain(n)
    const more = Number(/ and (\d+) more\.$/.exec(text)?.[1])
    expect(named.length + more).toBe(10)
  })
  test('short names all fit', () => {
    expect(heldJobsText(['a', 'b', 'c'])).toBe('3 jobs changed outside the app and are on hold: a, b, c.')
  })
  test('one job reads sensibly', () => {
    expect(heldJobsText(['x'])).toBe('1 job changed outside the app and is on hold: x.')
  })
  test('one name too long for the line: counted, never cut', () => {
    expect(heldJobsText(['n'.repeat(300), 'y'])).toBe('2 jobs changed outside the app and are on hold.')
  })
})

describe('listIds', () => {
  test('never cuts a name', () => {
    const t = listIds('Some jobs: ', ten, '.', 'Some jobs.')
    expect(t.length).toBeLessThanOrEqual(200)
    expect(t).not.toMatch(/-with-a-long-nam[^e]|-with-a-lon[^g]/)
  })
})

describe('unreadableText and cannotRunText', () => {
  test('long jobs and runs: within 200, every name whole', () => {
    const t = unreadableText(ten, ten)
    expect(t.length).toBeLessThanOrEqual(200)
    expect(t).toMatch(/^Some of your scheduler's jobs can't be read: /)
    for (const part of t
      .split(/[:(),]|and \d+ more/)
      .map((x) => x.trim())
      .filter((x) => x.startsWith('weekly')))
      expect(ten).toContain(part)
  })
  test('the old short text is unchanged', () => {
    expect(unreadableText(['a'], ['r'])).toBe(
      "Some of your scheduler's jobs can't be read: a. Some scheduled runs can't be read either (r); the rest still run.",
    )
    expect(unreadableText([], ['r'])).toBe("Some scheduled runs can't be read either (r); the rest still run.")
    expect(cannotRunText(['bg'])).toBe("Some jobs can't run on this computer: bg.")
  })
})
