import { expect, it } from 'vitest'
import { applyWidgetTicks } from '../src/widgets.ts'

it('a tick lands only on the item it was made on: not on one that moved up, was renamed or stands in another list', () => {
  const list = (...texts: string[]) => ({ type: 'list' as const, items: texts.map((text) => ({ text, done: false })) })
  const tick = { element: 0, item: 1, text: 'Charger', done: true }
  const done = (...e: ReturnType<typeof list>[]) =>
    applyWidgetTicks(e, [tick]).elements.flatMap((x) =>
      x.type === 'list' ? x.items.filter((i) => i.done).map((i) => i.text) : [],
    )
  expect(done(list('Passport', 'Charger'))).toEqual(['Charger'])
  expect(done(list('Charger', 'Passport'))).toEqual([])
  expect(done(list('Passport', 'Old charger'))).toEqual([])
  expect(done(list('Passport'), list('Passport', 'Charger'))).toEqual([])
  // nor one whose mark was changed after the tap
  const at = (s: number) => new Date(s * 1000).toISOString()
  const once = [{ type: 'list' as const, items: [{ text: 'Charger', done: false, at: at(5) }] }]
  const late = (s: number) => applyWidgetTicks(once, [{ ...tick, item: 0, at: at(s) }]).applied
  expect([late(4), late(6)]).toEqual([0, 1])
})
