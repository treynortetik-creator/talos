// #1776: a process's start identity must not depend on the reader's time zone. `ps -o lstart` prints local time, so a zone change
// made one live process read as a different one: the supervisor lost its lock and Main was restarted.

import { describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { tempHome } from './helpers.ts'

const mac = process.platform !== 'linux'
const ZONE_A = 'Asia/Tokyo'
const src = (f: string) => new URL(`../src/${f}`, import.meta.url).pathname
// skip: Linux reads /proc (no ps, no time zone in it), so this macOS ps path is not what runs there
describe.skipIf(!mac)('one process, two time zones (#1776)', () => {
  it('a supervisor that took the lock in one zone still holds it after its own zone changes', () => {
    const h = tempHome()
    // one disposable child: takes the lock, then the zone it runs in changes under it (as the Mac's does)
    const code = `import { takeLock, holdsLock, lockState } from '${src('supervisor/lock.ts')}'
const took = takeLock(${JSON.stringify(h)})
process.env.TZ = 'America/Chicago'
console.log(JSON.stringify({ took, holds: holdsLock(${JSON.stringify(h)}), state: lockState(${JSON.stringify(h)}) }))`
    const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', env: { ...process.env, TZ: ZONE_A } })
    expect(JSON.parse(r.stdout)).toEqual({ took: true, holds: true, state: 'mine' })
  })
})
