// gate-reads: install.sh kit/* apps/chronos/* scripts/install-*.sh

import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import {
  BUNDLED,
  cfgPath,
  flagOff,
  flagOn,
  hookCount,
  install,
  jobsOf,
  loaded,
  macSandbox,
  marker,
  markerPath,
  markerThere,
  plist,
  pyFails,
  recordPath,
  type SB,
  stateDir,
} from './root-install-sched-harness.ts'

it(
  'a partial scheduler failure leaves a working agent and retry loads each job once',
  () => {
    const sb = macSandbox()
    mkdirSync(stateDir(sb), { recursive: true })
    const victim = join(sb.root, 'notes')
    writeFileSync(victim, 'mine')
    symlinkSync(victim, markerPath(sb))
    flagOn(sb, 'fail-bootstrap-ui')
    const failed = install(sb)
    expect(failed.code, failed.out).toBe(0)
    expect(readFileSync(victim, 'utf8')).toBe('mine')
    expect(JSON.parse(readFileSync(join(sb.agent, '.mcp.json'), 'utf8')).mcpServers['talos-app']).toBeTruthy()
    expect(loaded(sb)).toEqual([])
    expect(existsSync(plist(sb, 'tick'))).toBe(false)
    expect(Object.keys(marker(sb)).sort()).toEqual(['at', 'reason', 'v']) // no user text or paths
    expect(marker(sb).reason).toBe('launchctl')
    expect(lstatSync(markerPath(sb)).mode & 0o777).toBe(0o600)
    expect(lstatSync(stateDir(sb)).mode & 0o777).toBe(0o700)
    const log = join(stateDir(sb), 'chronos-not-added.log')
    expect(lstatSync(log).mode & 0o777).toBe(0o600)

    flagOff(sb, 'fail-bootstrap-ui')
    expectRetry(sb)
  },
  scaled(400_000),
)

it(
  'a run killed with kill -9 in the middle of the Chronos installer is finished by the next run',
  () => {
    const sb = macSandbox()
    flagOn(sb, 'kill-on-bootstrap')
    const killed = install(sb)
    expect(killed.code, killed.out).toBeNull()
    expect(marker(sb).reason).toBe('unfinished')
    expect(readFileSync(recordPath(sb), 'utf8').trim()).toBe(BUNDLED)
    expect(existsSync(cfgPath(sb))).toBe(true)
    flagOff(sb, 'kill-on-bootstrap')
    expectRetry(sb, [])
  },
  scaled(400_000),
)

function expectRetry(sb: SB, memoryJob = ['talos-memory-index']) {
  const retry = install(sb)
  expect(retry.code, retry.out).toBe(0)
  expect(loaded(sb)).toEqual(['io.github.chronos.tick', 'io.github.chronos.ui'])
  expect(markerThere(sb)).toBe(false)
  const ids = jobsOf(sb).map((j) => j.id)
  expect(new Set(ids).size).toBe(ids.length)
  expect(
    jobsOf(sb)
      .filter((j) => j.enabled)
      .map((j) => j.id)
      .sort(),
  ).toEqual([...memoryJob, 'talos-weekly-snapshot', 'talos-weekly-wiki-lint'])
  expect(hookCount(sb)).toBe(1)
}

/** A second Talos clone: a folder with a kit/install.sh and a full copy of Chronos, so a record naming it is Talos's own. */
function otherClone(sb: SB) {
  const other = join(sb.root, 'other-clone')
  mkdirSync(join(other, 'kit'), { recursive: true })
  writeFileSync(join(other, 'kit', 'install.sh'), '')
  cpSync(BUNDLED, join(other, 'apps', 'chronos'), { recursive: true, filter: (p) => !p.includes('/tests') })
  return join(other, 'apps', 'chronos')
}

it(
  "a failed hook for a second agent leaves the first agent's scheduler running",
  () => {
    const sb = macSandbox()
    const first = install(sb)
    expect(first.code, first.out).toBe(0)
    expect(loaded(sb)).toEqual(['io.github.chronos.tick', 'io.github.chronos.ui'])
    // the record names another Talos clone's Chronos (an older checkout of the same product): the second agent's run moves it here
    writeFileSync(recordPath(sb), `${otherClone(sb)}\n`)
    const before = ['tick', 'ui'].map((l) => readFileSync(plist(sb, l), 'utf8'))
    pyFails(sb, '*talos-jobs.py*hook-add*')
    const sb2 = { ...sb, agent: join(sb.home, 'talos-agent-2') }
    const r = install(sb2)
    expect(r.code, r.out).toBe(0)

    expect(marker(sb).reason).toBe('hook')
    expect(loaded(sb)).toEqual(['io.github.chronos.tick', 'io.github.chronos.ui'])
    expect(['tick', 'ui'].map((l) => readFileSync(plist(sb, l), 'utf8'))).toEqual(before)
  },
  scaled(500_000),
)
