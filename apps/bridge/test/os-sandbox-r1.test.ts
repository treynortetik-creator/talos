import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchDefaults, mainLaunchArgs } from '../src/guards/main-launch.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = (p = 'tr1-') => {
  const d = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), p)))
  dirs.push(d)
  return d
}

test('Main refuses to launch when an active lock’s config is damaged', () => {
  const h = tmp()
  mkdirSync(join(h, 'guards'))
  writeFileSync(join(h, 'guards', 'settings.json'), '{}')
  writeFileSync(join(h, 'config.json'), '{"os_sandbox":true}')
  const folder = tmp('tr1-folder-')
  expect(mainLaunchArgs(['--x'], h, { cwd: folder }).refusal).toBeUndefined()
  writeFileSync(join(h, 'config.json'), '{ nope')
  const r = mainLaunchArgs(['--x'], h, { cwd: folder })
  expect(r.refusal).toContain('config.json cannot be read')
})

// the Talos homes of these tests sit in a temp folder: no folder besides the session's counts as one a session can write
beforeAll(() => {
  launchDefaults.writableRoots = []
})
afterAll(() => {
  launchDefaults.writableRoots = undefined
})
