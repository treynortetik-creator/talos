// #2077: the How to fix steps for "Your scheduler hasn't checked in lately" work for an unloaded tick, and say what the doctor says.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { TICK_MISSING_FIX } from '../../src/schedules/health-issues.ts'

const REPO = join(import.meta.dir, '..', '..', '..', '..')
const doctor = readFileSync(join(REPO, 'apps', 'chronos', 'lib', 'chronos_doctor.py'), 'utf8')

describe('tick_missing on a Mac', () => {
  const mac = TICK_MISSING_FIX.mac
  test("an unloaded tick gets the doctor's own next step, not a kickstart (which can't load it)", () => {
    const notLoaded = /Run \.\/install\.sh in your Talos folder again; it loads the tick\./.exec(doctor)?.[0]
    expect(notLoaded).toBeDefined()
    expect(mac).toContain('not loaded')
    expect(mac.toLowerCase()).toContain('run ./install.sh in your talos folder again')
    expect(mac.indexOf('install.sh')).toBeLessThan(mac.indexOf('kickstart'))
  })
  test('the kickstart is only for a tick that is loaded, the same command the doctor gives', () => {
    expect(doctor).toContain('Restart it: launchctl kickstart -k gui/$(id -u)/%s')
    expect(mac).toMatch(/loaded but stuck: `launchctl kickstart -k gui\/\$\(id -u\)\/io\.github\.chronos\.tick`/)
  })
})
