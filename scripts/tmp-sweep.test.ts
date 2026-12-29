// scripts/tmp-sweep.sh: the gate removes test folders that killed runs left directly in its $TMPDIR, once they are a day old.
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const SWEEP = join(here, 'tmp-sweep.sh')

it('only sweeps old test folders, leaving live data and link targets intact', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'sweep-'))
  onTestFinished(() => rmSync(tmp, { recursive: true, force: true }))
  const old = new Date(Date.now() - 48 * 3600_000)
  const keep = [
    'talos-restore-mine',
    'talos-sandbox-live',
    'talos-undo-copy',
    'other',
    'other/talos-bridge-test-nested',
  ]
  for (const name of [...keep, 'talos-bridge-test-old', 'talos-bridge-test-new']) {
    const dir = join(tmp, name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'data'), 'mine')
    if (!name.endsWith('-new')) utimesSync(dir, old, old)
  }
  const link = join(tmp, 'talos-bridge-test-link')
  symlinkSync(join(tmp, 'other'), link)
  lutimesSync(link, old, old)
  const r = spawnSync('bash', [SWEEP], { env: { PATH: process.env.PATH, TMPDIR: tmp }, encoding: 'utf8' })
  expect(r.status, r.stderr).toBe(0)
  expect(existsSync(join(tmp, 'talos-bridge-test-old'))).toBe(false)
  for (const name of [...keep, 'talos-bridge-test-new', 'talos-bridge-test-link'])
    expect(readFileSync(join(tmp, name, 'data'), 'utf8')).toBe('mine')
})
