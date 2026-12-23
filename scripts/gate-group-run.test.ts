// scripts/gate/group-run.pl: the shared group limiter (the pre-push fleet checks use it). The command goes in a process group of its own; at the time
// limit, or when the gate itself is stopped, the group is asked to stop with INT first (Playwright tears its web server down on INT
// only, and that server is in a group of its own that no group kill reaches), then TERM, then KILL, each after a wait.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { timeFactor } from '../packages/testkit/src/time-factor.ts'
import { waitForever } from './wait-loop.ts'

const here = dirname(fileURLToPath(import.meta.url))
const PL = join(here, 'gate', 'group-run.pl')
const F = timeFactor()
vi.setConfig({ testTimeout: 60_000 * F, hookTimeout: 60_000 * F })
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'grouprun-'))
  dirs.push(d)
  return d
}
// a command that writes the signals it is sent to <dir>/log, one a line; `ignore` lists the ones it does not stop for
const script = (d: string, ignore: string[]) =>
  `${['INT', 'TERM']
    .map((s) => `trap 'echo ${s} >> "${d}/log"; ${ignore.includes(s) ? ':' : 'exit 0'}' ${s}`)
    .join('; ')}; echo up > "${d}/up"; ${waitForever(d)}`
const signals = (d: string) =>
  existsSync(join(d, 'log')) ? readFileSync(join(d, 'log'), 'utf8').trim().split('\n') : []
const env = (extra: Record<string, string> = {}) => ({
  PATH: process.env.PATH ?? '',
  GATE_STOP_WAIT: '1',
  WEB_LIMIT_NAME: 'WEB_SPECS_LIMIT',
  ...extra,
})

describe('gate/group-run.pl', () => {
  it('a group that ignores INT gets TERM after the wait, and one that ignores both is killed', () => {
    const d = tmp()
    const r = spawnSync('perl', [PL, '1', 'sh', '-c', script(d, ['INT'])], { env: env(), encoding: 'utf8' })
    expect(r.status).toBe(142)
    expect(signals(d).slice(0, 2)).toEqual(['INT', 'TERM'])
    const e = tmp()
    const k = spawnSync('perl', [PL, '1', 'sh', '-c', script(e, ['INT', 'TERM'])], { env: env(), encoding: 'utf8' })
    expect(k.status).toBe(142) // gone by KILL, not hung
    expect(signals(e).slice(0, 2)).toEqual(['INT', 'TERM'])
  })
})
