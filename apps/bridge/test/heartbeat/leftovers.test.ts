// endLeftovers: the group of a source that has exited is signalled only while it has members, all of the source's session, and
// is not ours: TERM, a look again after the grace, KILL only if members are still there. Anything else signals nothing.
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { endLeftovers, type LeftoverDeps, type Member, type Spawned } from '../../src/heartbeat/leftovers.ts'

const REC: Spawned = { pid: 4242, pgid: 4242, sid: 4242 }

function fake(rounds: Array<Member[] | 'unknown'>, sid: (pid: number) => number | undefined = () => REC.sid) {
  const sent: string[] = []
  const lines: string[] = []
  let i = 0
  const deps: Partial<LeftoverDeps> = {
    members: async () => rounds[Math.min(i++, rounds.length - 1)] as Member[] | 'unknown',
    sessionOf: sid,
    signal: (g, sig) => {
      sent.push(`${sig} -${g}`)
    },
    sleep: async () => {},
    graceMs: 0,
    log: (l) => lines.push(l),
  }
  return { deps, sent, lines }
}
const m = (pid: number): Member => ({ pid, pgid: REC.pgid })

describe('endLeftovers', () => {
  test('members of another session are not signalled', async () => {
    const f = fake([[m(5001), m(5002)]], (pid) => (pid === 5002 ? 777 : REC.sid))
    expect(await endLeftovers(REC, f.deps)).toBe('none')
    expect(f.sent).toEqual([])
  })

  test('group 0, 1, our pid or our own group is never signalled', async () => {
    const own = Number(spawnSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }).stdout.trim())
    expect(own).toBeGreaterThan(1)
    for (const pgid of [0, 1, process.pid, own]) {
      const f = fake([[{ pid: 5001, pgid }]])
      expect(await endLeftovers({ pid: pgid, pgid, sid: REC.sid }, f.deps)).toBe('none')
      expect(f.sent).toEqual([])
    }
  })

  test('live members of the source session: TERM, then KILL only if they are still there', async () => {
    const gone = fake([[m(5001)], []])
    expect(await endLeftovers(REC, gone.deps)).toBe('ended')
    expect(gone.sent).toEqual(['SIGTERM -4242'])
    const stays = fake([[m(5001)], [m(5001)]])
    await endLeftovers(REC, stays.deps)
    expect(stays.sent).toEqual(['SIGTERM -4242', 'SIGKILL -4242'])
  })
})
