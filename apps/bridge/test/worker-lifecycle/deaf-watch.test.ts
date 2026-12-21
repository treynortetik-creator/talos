// The deaf-thread clock (deaf-watch.ts), ported from the Mac's DeafWatch cases: what is told when, and what starts a run over.
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEAF_NEEDS_YOU_AFTER_S, DEAF_NOTICE_AFTER_S } from '@talos-app/protocol'
import { parseCapture } from '../../src/supervisor/tmux-commands.ts'
import { type DeafStep, DeafWatch, deafLookOf, isDeaf } from '../../src/worker-lifecycle/deaf-watch.ts'

const run = (w: DeafWatch, from: number, to: number, deaf = true, wallBase = 1000): DeafStep[] => {
  const out: DeafStep[] = []
  for (let s = from; s <= to; s++) out.push(...w.observe(deaf, s, wallBase + s))
  return out
}
const kinds = (steps: DeafStep[]) => steps.map((s) => s.kind)

describe('DeafWatch (the Mac clock, ported)', () => {
  it('reads its waits from the protocol constants', () => {
    const w = new DeafWatch()
    expect(w.noticeAfter).toBe(DEAF_NOTICE_AFTER_S)
    expect(w.needsYouAfter).toBe(DEAF_NEEDS_YOU_AFTER_S)
  })
  it('only the three screen reasons are deaf', () => {
    for (const why of ['row_under_box', 'no_input_box', 'box_not_at_column_0']) expect(isDeaf(why)).toBe(true)
    for (const why of ['box_not_empty', 'prompt_on_pane', 'usage_limit', 'unreadable', null, undefined])
      expect(isDeaf(why)).toBe(false)
  })
  it('the notice comes once at the wait and needs-you once at the long wait', () => {
    const w = new DeafWatch(60, 600)
    expect(kinds(run(w, 0, 900))).toEqual(['notice', 'needsYou'])
  })
  it('nothing before the wait, nothing flagged before the long wait', () => {
    const w = new DeafWatch(60, 600)
    expect(run(w, 0, 59)).toEqual([])
    expect(kinds(w.observe(true, 60, 60))).toEqual(['notice'])
    expect(run(w, 61, 599, true, 0)).toEqual([])
    expect(kinds(w.observe(true, 600, 600))).toEqual(['needsYou'])
  })
  it('needs-you falling due before the notice still tells first', () => {
    const w = new DeafWatch(60, 30)
    expect(kinds(run(w, 0, 40))).toEqual(['notice', 'needsYou'])
  })
  it('time nobody saw is not counted: one look after a long gap, or two glimpses, pass nothing', () => {
    const w = new DeafWatch(60, 600)
    w.observe(true, 0, 0)
    expect(w.observe(true, 5000, 5000)).toEqual([])
    expect(w.noticed).toBe(false)
    const g = new DeafWatch(60, 600)
    run(g, 0, 19)
    expect(run(g, 1000, 1019)).toEqual([])
    expect(g.noticed).toBe(false)
    expect(g.observed).toBeLessThan(40)
  })
  it('a clear look then a gap ends the run, and the next deaf look starts a new one', () => {
    const w = new DeafWatch(60, 600)
    run(w, 0, 70, true, 100)
    expect(w.noticed).toBe(true)
    expect(w.observe(false, 71, 171)).toEqual([])
    expect(w.observe(true, 200, 300)).toEqual([{ kind: 'recovered', sinceWall: 100 }])
    expect(w.noticed).toBe(false)
    expect(w.sinceWall).toBe(300)
  })
  it('a flicker does not reset the clock', () => {
    const w = new DeafWatch(60, 600)
    run(w, 0, 29, true, 0)
    run(w, 30, 34, false, 0)
    expect(run(w, 35, 64, true, 0)).toEqual([])
    expect(kinds(w.observe(true, 65, 65))).toEqual(['notice'])
  })
  it('recovery comes once after the clear stretch, and the next run tells again', () => {
    const w = new DeafWatch(60, 600)
    run(w, 0, 700, true, 5000)
    expect(w.observe(false, 701, 5701)).toEqual([])
    expect(w.needsYou).toBe(true)
    expect(w.observe(false, 706, 5706)).toEqual([])
    expect(w.observe(false, 711, 5711)).toEqual([{ kind: 'recovered', sinceWall: 5000 }])
    expect(w.observe(false, 720, 5720)).toEqual([])
    run(w, 800, 859, true, 6000)
    expect(kinds(w.observe(true, 860, 6860))).toEqual(['notice'])
  })
  it('a blip that was never told is over without a word', () => {
    const w = new DeafWatch(60, 600)
    run(w, 0, 5)
    w.observe(false, 6, 6)
    expect(w.observe(false, 17, 17)).toEqual([])
    expect(w.sinceWall).toBeNull()
  })
  it('an owed pointer refused 45 ticks in a row is told and flagged, in order, once', () => {
    const w = new DeafWatch()
    expect(w.pointerTries).toBe(45)
    for (let i = 1; i < 45; i++) {
      expect(w.pointerRefused(1000 + i)).toEqual([])
      w.observe(false, i, 1000 + i) // a screen read that looks fine: no help, no harm
    }
    expect(kinds(w.pointerRefused(1045))).toEqual(['notice', 'needsYou'])
    expect(w.sinceWall).toBe(1045)
    expect(w.pointerRefused(1046)).toEqual([])
  })
  it('a thread already told by the screen reads is only flagged by the pointer streak', () => {
    const w = new DeafWatch(0.5, 600)
    w.observe(true, 0, 5)
    expect(kinds(w.observe(true, 1, 6))).toEqual(['notice'])
    w.pointerTries = 2
    expect(w.pointerRefused(7)).toEqual([])
    expect(kinds(w.pointerRefused(8))).toEqual(['needsYou'])
  })
  it('a pointer that goes through starts the count over; so does the end of a run', () => {
    const w = new DeafWatch()
    w.pointerTries = 3
    w.pointerRefused(1)
    w.pointerRefused(2)
    w.pointerNotRefused()
    expect(w.pointerRefused(3)).toEqual([])
    expect(w.pointerRefused(4)).toEqual([])
    expect(kinds(w.pointerRefused(5))).toEqual(['notice', 'needsYou'])
    w.end()
    expect(w.refusedStreak).toBe(0)
    expect(w.needsYou).toBe(false)
  })
  it('end() says recovered only for a run that was told', () => {
    const w = new DeafWatch()
    expect(w.end()).toEqual([])
    w.pointerTries = 1
    w.pointerRefused(77)
    expect(w.end()).toEqual([{ kind: 'recovered', sinceWall: 77 }])
    expect(w.end()).toEqual([])
  })
  it('refusals are counted per hour, old ones age out, and the list is bounded', () => {
    const w = new DeafWatch()
    for (let i = 0; i < 640; i++) w.countRefusal(10_000 + i)
    expect(w.refusalsInLastHour(10_700)).toBe(640)
    expect(w.refusalsInLastHour(13_700)).toBe(539)
    w.countRefusal(20_000)
    expect(w.refusalsInLastHour(20_000)).toBe(1)
    const b = new DeafWatch()
    for (let i = 0; i < 6000; i++) b.countRefusal(50_000 + i * 0.1)
    expect(b.refusals.length).toBeLessThanOrEqual(5000)
  })
  it('minutes: null before a run, at least 1 once begun', () => {
    const w = new DeafWatch(60, 600)
    expect(w.minutes()).toBeNull()
    w.observe(true, 0, 0)
    expect(w.minutes()).toBe(1)
    run(w, 1, 130)
    expect(w.minutes()).toBe(2)
  })
})

describe('deafLookOf: the pane read the way the guard reads it for an empty-box press', () => {
  const FIX = join(import.meta.dir, '../../../desktop/Tests/Fixtures/real-2.1.318')
  const cap = (name: string) => parseCapture(readFileSync(join(FIX, `${name}.txt`), 'utf8'))
  it('an empty input box is clear; a row Talos does not know under it is deaf', () => {
    const rows = cap('empty-input')
    expect(deafLookOf(rows)).toBe('clear')
    const at = rows.findLastIndex((r) => r.trim() !== '')
    expect(deafLookOf([...rows.slice(0, at + 1), '⏺ Buy $50 of credits'])).toBe('deaf')
  })
  it('an unread pane says nothing', () => {
    expect(deafLookOf(null)).toBe('none')
  })
})
