// #2039: Restart scheduler. launchctl and systemctl are behind `ToolRun`, so this runs on any machine.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RESTART_SCHEDULER_ANSWER_MS } from '@talos-app/protocol'
import { passwdHome } from '../../src/own-home.ts'
import { ChronosAdapter } from '../../src/schedules/chronos-adapter.ts'
import { ClosedAdapter } from '../../src/schedules/closed-adapter.ts'
import {
  MAX_RESTART_STEPS,
  NOT_OWN_HOME_TEXT,
  notOwnHome,
  restartTick,
  TOOL_DEADLINE_MS,
  type ToolResult,
  type ToolRun,
} from '../../src/schedules/restart-tick.ts'
import { onControl } from '../../src/schedules/service-frames.ts'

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
  test("the app's wait for a restart is longer than the bridge's worst case", () => {
    expect(RESTART_SCHEDULER_ANSWER_MS).toBeGreaterThan(MAX_RESTART_STEPS * TOOL_DEADLINE_MS)
  })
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
  test('mac (#2077): after the bootstrap, only what launchd lists decides the answer, never a kickstart', async () => {
    let first = true
    const t = tools((_c, a) => {
      if (a[0] === 'kickstart') {
        if (first) {
          first = false
          return fail('Could not find service', 113)
        }
        return fail('timed out', 1) // a second kickstart is never what answers
      }
      return ok
    })
    expect((await restartTick({ host: 'mac', uid: 501, home: '/h', run: t.run })).ok).toBe(true)
    expect(t.calls.filter((c) => c.startsWith('launchctl kickstart'))).toHaveLength(1)
  })
  test('mac (#2077 R1-2): a bootstrap that fails because the tick got loaded in between is a restart, not a failure', async () => {
    const t = tools((_c, a) => {
      if (a[0] === 'kickstart') return fail('Could not find service', 113)
      if (a[0] === 'bootstrap') return fail('Bootstrap failed: 5: Input/output error', 5)
      return ok // print: launchd lists it
    })
    expect(await restartTick({ host: 'mac', uid: 501, home: '/h', run: t.run })).toEqual({
      ok: true,
      text: 'Restarted. The scheduler is checking in again.',
    })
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
  test('mac: a kickstart that fails for another reason is reported as it is, with no bootstrap', async () => {
    const t = tools(() => fail('Operation not permitted', 1))
    const r = await restartTick({ host: 'mac', uid: 501, home: '/h', run: t.run })
    expect(r.ok).toBe(false)
    expect(r.text).toContain('Operation not permitted')
    expect(t.calls).toEqual(['launchctl kickstart -k gui/501/io.github.chronos.tick'])
  })
  test('mac: launchd refusing says why', async () => {
    const t = tools(() => fail('Bootstrap failed: 5: Input/output error', 113))
    const r = await restartTick({ host: 'mac', uid: 501, home: '/h', run: t.run })
    expect(r.ok).toBe(false)
    expect(r.text).toContain('Input/output error')
  })
  test('linux: enable the timer, then start the tick once', async () => {
    const t = tools(() => ok)
    const r = await restartTick({ host: 'linux', uid: 1000, home: '/h', run: t.run })
    expect(r.ok).toBe(true)
    expect(t.calls).toEqual([
      'systemctl --user enable --now chronos-tick.timer',
      'systemctl --user start --no-block chronos-tick.service',
    ])
  })
  test('linux: a failing systemctl is reported', async () => {
    const t = tools(() => fail('Unit chronos-tick.timer is masked.'))
    const r = await restartTick({ host: 'linux', uid: 1000, home: '/h', run: t.run })
    expect(r).toMatchObject({ ok: false })
    expect(r.text).toContain('is masked')
  })
  test('linux: with no systemd user session it says so, and it is neither "restarted" nor a bare tool error', async () => {
    // the real stderr and exit code of `systemctl --user enable --now` with no user bus
    const t = tools(() => fail('Failed to connect to user scope bus via local transport: No such file or directory'))
    const r = await restartTick({ host: 'linux', uid: 1000, home: '/h', run: t.run })
    expect(r.ok).toBe(false)
    expect(r.text).toContain('no systemd user session')
    expect(r.text).toContain('/etc/wsl.conf')
    expect(r.text).toContain('loginctl enable-linger')
    expect(r.text).not.toContain('Failed to connect')
    expect(r.text.length).toBeLessThanOrEqual(300)
    expect(t.calls).toEqual(['systemctl --user enable --now chronos-tick.timer'])
  })
  test('linux: the same words when only the second call finds no bus', async () => {
    const t = tools((_c, a) => (a[1] === 'start' ? fail('Failed to connect to bus: No medium found') : ok))
    const r = await restartTick({ host: 'linux', uid: 1000, home: '/h', run: t.run })
    expect(r.ok).toBe(false)
    expect(r.text).toContain('no systemd user session')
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
  test("#2077: the guard compares folders, not spellings, and fails open when it can't read one", () => {
    const real = mkdtempSync(join(tmpdir(), 'restart-real-'))
    const link = join(mkdtempSync(join(tmpdir(), 'restart-link-')), 'home')
    symlinkSync(real, link)
    expect(notOwnHome(real, real)).toBe(false)
    expect(notOwnHome(link, real)).toBe(false)
    expect(notOwnHome(mkdtempSync(join(tmpdir(), 'restart-other-')), real)).toBe(true)
    expect(notOwnHome(join(real, 'missing'), real)).toBe(false)
    expect(notOwnHome(real, '')).toBe(false)
  })
  test('an injected runner is never refused (the tests above use a pretend /h)', async () => {
    const t = tools(() => ok)
    expect((await restartTick({ host: 'linux', uid: 501, home: '/nowhere', run: t.run })).ok).toBe(true)
  })
  test('windows: no tool is run', async () => {
    const t = tools(() => ok)
    const r = await restartTick({ host: 'windows', uid: 0, home: 'C:/h', run: t.run })
    expect(r.ok).toBe(false)
    expect(t.calls).toEqual([])
  })
})

describe('the adapters', () => {
  test('ChronosAdapter.restartScheduler runs through its injected tool runner', async () => {
    const t = tools(() => ok)
    const a = new ChronosAdapter({
      bin: '/nope',
      timeoutMs: 1000,
      ownerHost: 'linux',
      env: { home: '/h' },
      runTool: t.run,
    })
    expect((await a.restartScheduler()).ok).toBe(true)
    expect(t.calls[0]).toBe('systemctl --user enable --now chronos-tick.timer')
  })
  test('a closed adapter refuses', async () => {
    const a = new ClosedAdapter('not_installed', {
      tz: 'UTC',
      hostLabel: 'This Mac',
      now: () => '2026-12-17T00:00:00Z',
    })
    expect((await a.restartScheduler()).ok).toBe(false)
  })
})

describe('the schedule.control handler', () => {
  function service(adapter: { restartScheduler(): Promise<{ ok: boolean; text: string }> }) {
    const out: string[] = []
    const self = {
      stale: () => false,
      lastGood: {},
      readOnly: () => null,
      safeSnapshot: async () => ({}),
      err: (code: string, message: string) => void out.push(`err ${code} ${message}`),
      ack: () => void out.push('ack'),
      refresh: async () => void out.push('refresh'),
    }
    const run = () =>
      onControl.call(
        self as never,
        { id: 'f1', action: 'restart_scheduler', schedule_id: null } as never,
        {
          state: 'ready',
          adapter,
        } as never,
      )
    return { out, run }
  }
  test('success acks and refreshes', async () => {
    const s = service({ restartScheduler: async () => ({ ok: true, text: 'Restarted.' }) })
    await s.run()
    expect(s.out).toEqual(['ack', 'refresh'])
  })
  test('failure answers with the reason, no ack', async () => {
    const s = service({ restartScheduler: async () => ({ ok: false, text: 'launchd would not start it.' }) })
    await s.run()
    expect(s.out).toEqual(['err scheduler_unavailable launchd would not start it.'])
  })
})
