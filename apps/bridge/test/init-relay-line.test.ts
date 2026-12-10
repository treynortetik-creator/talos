import { afterEach, beforeEach, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  RELAY_NEXT_START_LINE,
  RELAY_PICKED_UP_LINE,
  type RelayLineFacts,
  relayPickupLine,
} from '../src/init-relay-line.ts'
import type { BridgeLiveness, BridgeStatusFile } from '../src/status-file.ts'
import { releaseLock, takeLock } from '../src/supervisor/lock.ts'

let home = ''
let userHome = ''
const writeSupervisorJson = (runtime: string) =>
  writeFileSync(join(home, 'supervisor.json'), JSON.stringify({ agent_dir: home, main: { runtime } }))
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'talos-relay-line-'))
  userHome = mkdtempSync(join(tmpdir(), 'talos-relay-line-user-'))
  writeSupervisorJson('sdk')
})
afterEach(() => {
  releaseLock(home)
  rmSync(home, { recursive: true, force: true })
  rmSync(userHome, { recursive: true, force: true })
})

const status = { pid: 1, mode: 'live', relay: { connected: false } } as unknown as BridgeStatusFile
const live = (relayConnected = false): BridgeLiveness => ({ state: 'live', status, relayConnected, ageMs: 1000 })
const facts = (phase: string | undefined, bridge: BridgeLiveness): RelayLineFacts => ({
  phase: () => phase,
  bridge: () => bridge,
})

it('says the bridge connects by itself while SDK Main runs and its hosted bridge is up with no relay', () => {
  expect(takeLock(home)).toBe(true)
  expect(relayPickupLine(home, userHome, facts('running', live()))).toBe(RELAY_PICKED_UP_LINE)
})

it('says the next start when SDK Main is stopped, though the supervisor still holds the lock', () => {
  expect(takeLock(home)).toBe(true)
  for (const phase of ['stopped', 'idle', undefined])
    expect(relayPickupLine(home, userHome, facts(phase, live()))).toBe(RELAY_NEXT_START_LINE)
})

it('says the next start when the hosted bridge gave up (its process is gone)', () => {
  expect(takeLock(home)).toBe(true)
  const dead: BridgeLiveness = { state: 'dead', status, ageMs: 5000 }
  expect(relayPickupLine(home, userHome, facts('running', dead))).toBe(RELAY_NEXT_START_LINE)
  expect(relayPickupLine(home, userHome, facts('running', { state: 'none' }))).toBe(RELAY_NEXT_START_LINE)
})

it('says the next start for a hosted bridge that already has a relay, which never watches for one', () => {
  expect(takeLock(home)).toBe(true)
  expect(relayPickupLine(home, userHome, facts('running', live(true)))).toBe(RELAY_NEXT_START_LINE)
})

it('says the next start with no supervisor, or Main on the terminal runtime', () => {
  expect(relayPickupLine(home, userHome, facts('running', live()))).toBe(RELAY_NEXT_START_LINE)
  expect(takeLock(home)).toBe(true)
  writeSupervisorJson('cli')
  expect(relayPickupLine(home, userHome, facts('running', live()))).toBe(RELAY_NEXT_START_LINE)
})

it('reads the real files: a stopped supervisor status with a dead bridge file says the next start', () => {
  expect(takeLock(home)).toBe(true)
  writeFileSync(join(home, 'supervisor-status.json'), JSON.stringify({ phase: 'stopped', stopReason: 'start_failed' }))
  expect(relayPickupLine(home, userHome)).toBe(RELAY_NEXT_START_LINE)
})
