import { expect, it } from 'bun:test'
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homeNews } from '../src/home-news.ts'
import { testTempDir } from './temp-dirs.ts'

it('a file written again only to say its writer lives is no news; what it says is, and so is a sure event', () => {
  const home = testTempDir('talos-home-news-')
  for (const d of ['sdk-host', 'auto-update', 'run']) mkdirSync(join(home, d))
  const event = homeNews(home)
  let n = 0
  const check = (o: object) =>
    writeFileSync(join(home, 'main-restart-check.json'), JSON.stringify({ at: `2026-12-29T12:00:0${n++}Z`, ...o }))
  const news = (sure = false) => event(sure)()
  const last = { at: '2026-12-29T11:00:00Z', control_id: 'a', outcome: 'restarted' }
  check({ last })
  expect(news()).toBe(true)
  check({ last })
  for (const d of ['sdk-host', 'auto-update']) utimesSync(join(home, d), n, n)
  expect([news(), news(true), news()]).toEqual([false, true, false])
  for (const o of [{ last, needs_you: { kind: 'dialog' } }, { last: { ...last, control_id: 'b' } }]) {
    check(o)
    expect(news()).toBe(true)
  }
  writeFileSync(join(home, 'signin-app.json'), '{}') // sign-in and permission files count as before
  expect(news()).toBe(true)
})
