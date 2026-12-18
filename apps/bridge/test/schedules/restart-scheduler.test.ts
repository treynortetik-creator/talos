// #2039: Restart scheduler. launchctl and systemctl are behind `ToolRun`, so this runs on any machine.
import { describe, expect, test } from 'bun:test'
import { RESTART_SCHEDULER_ANSWER_MS } from '@talos-app/protocol'
import { ChronosAdapter } from '../../src/schedules/chronos-adapter.ts'
import { ClosedAdapter } from '../../src/schedules/closed-adapter.ts'
import {
  MAX_RESTART_STEPS,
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
    expect(t.calls).toEqual([
      'launchctl kickstart -k gui/501/io.github.chronos.tick',
      'launchctl bootstrap gui/501 /h/Library/LaunchAgents/io.github.chronos.tick.plist',
      'launchctl kickstart -k gui/501/io.github.chronos.tick',
    ])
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
