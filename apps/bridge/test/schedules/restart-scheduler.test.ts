// #2039: Restart scheduler. launchctl and systemctl are behind `ToolRun`, so this runs on any machine.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { passwdHome } from '../../src/own-home.ts'
import {
  MAX_RESTART_STEPS,
  NOT_OWN_HOME_TEXT,
  restartTick,
  type ToolResult,
  type ToolRun,
} from '../../src/schedules/restart-tick.ts'

const ok: ToolResult = { status: 0, stdout: '', stderr: '' }
const fail = (stderr: string, status = 1): ToolResult => ({ status, stdout: '', stderr })
function tools(answer: (cmd: string, args: string[]) => ToolResult) {
  const calls: string[] = []
  const run: ToolRun = async (cmd, args) => {
    calls.push(`${cmd} ${args.join(' ')}`)
    return answer(cmd, args)
  }
  return { calls, run }
}

describe('restartTick', () => {
  test('mac: kickstart -k on the tick', async () => {
    const t = tools(() => ok)
    const r = await restartTick({ host: 'mac', uid: 501, home: '/h', run: t.run })
    expect(r.ok).toBe(true)
    expect(t.calls).toEqual(['launchctl kickstart -k gui/501/io.github.chronos.tick'])
  })
  test('mac: a tick that is not loaded is bootstrapped from its plist, then started', async () => {
    let first = true
    const t = tools((_c, a) => {
      if (a[0] === 'kickstart' && first) {
        first = false
        return fail('Could not find service', 113)
      }
      return ok
    })
    const r = await restartTick({ host: 'mac', uid: 501, home: '/h', run: t.run })
    expect(r.ok).toBe(true)
    // #2077: the plist has RunAtLoad, so the bootstrap has already started a tick. A second `kickstart -k` would kill it and outlive
    // the deadline ("timed out" for a restart that worked): launchd is only asked, read-only, whether it lists the tick now.
    expect(t.calls).toEqual([
      'launchctl kickstart -k gui/501/io.github.chronos.tick',
      'launchctl bootstrap gui/501 /h/Library/LaunchAgents/io.github.chronos.tick.plist',
      'launchctl print gui/501/io.github.chronos.tick',
    ])
    expect(t.calls.length).toBeLessThanOrEqual(MAX_RESTART_STEPS)
  })
  test('mac (#2077): a bootstrap that launchd then does not list is a failure, and says so', async () => {
    let first = true
    const t = tools((_c, a) => {
      if (a[0] === 'kickstart' && first) {
        first = false
        return fail('Could not find service', 113)
      }
      if (a[0] === 'print') return fail('Could not find service "io.github.chronos.tick"', 113)
      return ok
    })
    const r = await restartTick({ host: 'mac', uid: 501, home: '/h', run: t.run })
    expect(r.ok).toBe(false)
    expect(r.text).toContain('does not list it')
  })
  test("#2077: with the real tools, a HOME that is not this user's own is refused before any tool runs (mac and linux)", async () => {
    // the stand-in for the real tools goes behind the same guard, so a regression turns this red without running launchctl
    const pretend = mkdtempSync(join(tmpdir(), 'restart-home-'))
    for (const host of ['mac', 'linux'] as const) {
      const t = tools(() => ok)
      const r = await restartTick({ host, uid: 501, home: pretend, realTools: t.run })
      expect(r).toEqual({ ok: false, text: NOT_OWN_HOME_TEXT })
      expect(t.calls).toEqual([])
    }
    // the control: this user's own home goes through to the tools
    const own = tools(() => ok)
    expect((await restartTick({ host: 'linux', uid: 501, home: passwdHome() ?? '', realTools: own.run })).ok).toBe(true)
    expect(own.calls.length).toBeGreaterThan(0)
  })
})
