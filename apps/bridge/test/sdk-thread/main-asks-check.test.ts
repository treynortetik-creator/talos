// MainAsks.prepare and the settings record the hub checks (#236): a start that cannot read Main's folders must not leave the last start's
// record behind, so the hub refuses (and tells the owner) rather than checking against stale data.
import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MainAsks } from '../../src/sdk-thread/main-asks.ts'

const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

test('a start that cannot read the folders removes the previous start’s settings record', () => {
  const home = mkdtempSync(join(tmpdir(), 'talos-mainchk-'))
  roots.push(home)
  const good = join(home, 'good')
  const bad = join(home, 'bad')
  mkdirSync(good)
  mkdirSync(bad)
  symlinkSync('/nohome/alex/elsewhere', join(bad, '.git')) // a .git that is a link: the folders cannot be read
  const audit: string[] = []
  const asks = new MainAsks(
    {},
    () => true,
    (e) => void audit.push(e),
  )
  const record = join(home, 'workers', '_main', 'project-check.json')
  asks.prepare(home, good, ['user'])
  expect(existsSync(record)).toBe(true)
  asks.prepare(home, bad, ['user'])
  expect(existsSync(record)).toBe(false)
  expect(audit).toContain('main_ask_check_missing')
})
