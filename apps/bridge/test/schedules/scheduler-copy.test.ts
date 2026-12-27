// The scheduler that runs is behind the installed Talos: health and doctor say so and since when, Update brings it up to date, and a
// refresh put off because a job was running is tried again once it is quiet. Throwaway folders; launchctl is always a stand-in.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { ChronosAdapter } from '../../src/schedules/chronos-adapter.ts'
import { runTool, type ToolRun } from '../../src/schedules/restart-tick.ts'
import {
  type RefreshRun,
  runRefresh,
  STILL_UPDATING,
  schedulerCopy,
  timerOut,
  updateRunning,
} from '../../src/schedules/scheduler-copy.ts'
import { retryUpdate } from '../../src/schedules/service-runner.ts'
import { longTimeouts, REPO } from './harness.ts'

setDefaultTimeout(t(10_000))

longTimeouts() // some tests run the real bridge, the real Chronos, or the real update script and installer

const made: Array<() => void> = []
afterEach(() => {
  for (const f of made.splice(0)) f()
})
const DEC1 = new Date('2026-12-01T10:00:00Z')
/** The installer's own entry: an update leaves any other as it is. */
const TICK = readFileSync(join(REPO, 'apps/chronos/launchd/io.github.chronos.tick.plist.tmpl'), 'utf8')

/** A Mac whose tick runs `~/.local/share/chronos`, a copy that is a version behind the checkout in use (`repo`). */
function mac(home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-copy-')))) {
  made.push(() => rmSync(home, { recursive: true, force: true }))
  const put = (rel: string, body: string) => {
    mkdirSync(join(home, rel, '..'), { recursive: true })
    writeFileSync(join(home, rel), body)
  }
  const chronos = (rel: string, version: string) => {
    for (const d of ['bin', 'ui', 'hooks', 'examples']) put(`${rel}/${d}/x`, d)
    put(`${rel}/lib/chronoslib.py`, version)
    return join(home, rel)
  }
  const checkout = (name: string, version: string) => {
    put(`${name}/kit/install.sh`, '')
    return chronos(`${name}/apps/chronos`, version)
  }
  const live = chronos('.local/share/chronos', 'v1')
  const shipped = checkout('talos', 'v2')
  utimesSync(join(live, 'lib', 'chronoslib.py'), DEC1, DEC1)
  const tick = (dir: string) =>
    put(
      'Library/LaunchAgents/io.github.chronos.tick.plist',
      TICK.replace('__INSTALL_DIR__', dir)
        .replace('__CONFIG__', `${home}/.config/chronos/config.json`)
        .replace('__TALOS_PYTHON__', '')
        .replaceAll('__HOME_DIR__', `${home}/.chronos`),
    )
  const record = (dir: string) => put('.config/talos/chronos-dir', `${dir}\n`)
  tick(live)
  record(shipped)
  const env = { userHome: home, repo: join(home, 'talos'), raw: {} }
  const update = () => cpSync(shipped, live, { recursive: true })
  return { home, put, live, shipped, checkout, chronos, tick, record, env, update }
}

describe('is the scheduler that runs the one that comes with this Talos?', () => {
  test('a copy from before the update is behind, since its files were written; the same files are current', () => {
    const m = mac()
    expect(schedulerCopy(m.env)).toEqual({ state: 'behind', since: DEC1.toISOString() })
    m.update()
    m.put('.local/share/chronos/lib/__pycache__/a.pyc', 'cache')
    expect(schedulerCopy(m.env)).toEqual({ state: 'current' })
    m.put('.local/share/chronos/lib/old.py', '')
    expect(schedulerCopy(m.env)?.state).toBe('behind')
  })
})

describe('Update, on the Mac', () => {
  const restarted: string[] = []
  /** What launchd answers to `print` and `kickstart`; a bootstrap makes it 0. */
  let launchd = { status: 0, stderr: '' }
  const tool: ToolRun = async (cmd, args) => {
    restarted.push(`${cmd} ${args[0]}`)
    if (args[0] === 'bootstrap') {
      launchd = { status: 0, stderr: '' }
      return { status: 0, stdout: '', stderr: '' }
    }
    return { stdout: '', ...launchd }
  }
  const adapter = (m: ReturnType<typeof mac>, run: RefreshRun) => {
    restarted.length = 0
    launchd = { status: 0, stderr: '' }
    return new ChronosAdapter({
      bin: '/nope',
      timeoutMs: 15_000,
      ownerHost: 'mac',
      env: { home: m.home },
      runTool: tool,
      copy: { repo: m.env.repo, raw: {}, run },
    })
  }

  test('a scheduler that is behind is updated, with this checkout’s script, and not restarted a second time', async () => {
    const m = mac()
    const scripts: string[] = []
    const a = adapter(m, async (s, env) => {
      scripts.push(s, env.HOME as string)
      m.update()
      return 'The scheduler was updated too.'
    })
    expect(await a.restartScheduler()).toEqual({ ok: true, text: 'The scheduler was updated.' })
    expect(scripts).toEqual([join(m.shipped, 'refresh-live.sh'), m.home])
    expect(restarted).toEqual(['launchctl print']) // asked, never kicked: that would kill the pass the installer just started
  })

  test('another update is at it, by its answer or by its lock: the tick is left alone, behind or not', async () => {
    const other = "The scheduler wasn't updated this time (another update was doing it). It'll try again soon."
    expect(await adapter(mac(), async () => other).restartScheduler()).toEqual({ ok: false, text: STILL_UPDATING })
    expect(restarted).toEqual([])

    const never: RefreshRun = () => Promise.reject(new Error('ran'))
    for (const config of [undefined, '{"home_dir":"~/elsewhere"}', 'not json']) {
      const m = mac()
      if (config) m.put('.config/chronos/config.json', config)
      const lock = join(m.home, config?.includes('elsewhere') ? 'elsewhere' : '.chronos', 'refresh.lock')
      const a = adapter(m, never)
      mkdirSync(lock, { recursive: true })
      expect(await a.restartScheduler()).toEqual({ ok: false, text: STILL_UPDATING })
      // the installer copies the files first and loads the tick after: up to date by its files, and still not to be kicked
      m.update()
      expect(await a.restartScheduler()).toEqual({ ok: false, text: STILL_UPDATING })
      expect(restarted).toEqual([])
      // a lock left by a run that died is no reason to refuse a restart for good
      utimesSync(lock, DEC1, DEC1)
      expect(updateRunning(m.env)).toBe(false)
      expect((await a.restartScheduler()).ok).toBe(true)
    }
  })
})

describe('Update, with the real refresh-live.sh and install.sh', () => {
  /** launchctl, uname, plutil and xcode-select are stand-ins; launchctl keeps what it was told to load in a file. */
  function realMac(o: { loaded: boolean; bootstrap?: string }) {
    const m = mac()
    const keep = (s: string) => !/\/(tests|__pycache__)$/.test(s)
    rmSync(join(m.home, 'talos/apps/chronos'), { recursive: true })
    cpSync(join(REPO, 'apps', 'chronos'), join(m.home, 'talos/apps/chronos'), { recursive: true, filter: keep })
    // the runtime copy install.sh --copy made: its folders and nothing else (a whole checkout there would not be its own copy)
    rmSync(join(m.home, '.local/share/chronos'), { recursive: true })
    for (const d of ['bin', 'lib', 'ui', 'hooks', 'examples'])
      cpSync(join(REPO, 'apps', 'chronos', d), join(m.home, '.local/share/chronos', d), {
        recursive: true,
        filter: keep,
      })
    m.put('.local/share/chronos/lib/chronoslib.py', '# an old version\n')
    m.put('.config/chronos/config.json', '{}')
    m.put('.config/chronos/jobs.json', '[]')
    const tool = (name: string, body: string) => {
      m.put(`stand-in/${name}`, `#!/bin/bash\n${body}\n`)
      chmodSync(join(m.home, 'stand-in', name), 0o755)
    }
    tool('uname', 'echo Darwin')
    tool('plutil', 'exit 0')
    tool('xcode-select', 'exit 0')
    tool(
      'launchctl',
      `L="${m.home}/loaded"; echo "$1" >> "${m.home}/calls"
case "$1" in
  print|kickstart) [ -e "$L" ] || { echo 'Could not find service' >&2; exit 113; } ;;
  bootout) rm -f "$L" ;;
  bootstrap) ${o.bootstrap ?? ''}
    : > "$L" ;;
esac`,
    )
    if (o.loaded) m.put('loaded', '')
    const path = `${join(m.home, 'stand-in')}:${process.env.PATH}`
    const a = new ChronosAdapter({
      bin: '/nope',
      timeoutMs: 15_000,
      ownerHost: 'mac',
      env: { home: m.home, path },
      runTool: (cmd, args) => runTool(join(m.home, 'stand-in', cmd), args),
      copy: {
        repo: m.env.repo,
        raw: {},
        run: (s, env, _ms, args) =>
          runRefresh(s, { ...env, CHRONOS_TEST_MODE: '1', CHRONOS_PRINT_TRIES: '1' }, 50_000, args),
      },
    })
    const calls = () => readFileSync(join(m.home, 'calls'), 'utf8').trim().split('\n')
    return { ...m, a, calls, isLoaded: () => existsSync(join(m.home, 'loaded')) }
  }

  test('a loaded tick: updated, loaded again by the installer, never kicked', async () => {
    const m = realMac({ loaded: true })
    expect(await m.a.restartScheduler()).toEqual({ ok: true, text: 'The scheduler was updated.' })
    expect(schedulerCopy(m.env)?.state).toBe('current')
    expect(m.isLoaded()).toBe(true)
    expect(m.calls()).not.toContain('kickstart')
  })

  test('opened again after "Remove Talos": the timer is put back, with the jobs; another scheduler than Talos\u2019s is not', async () => {
    const m = realMac({ loaded: false })
    const tick = join(m.home, 'Library/LaunchAgents/io.github.chronos.tick.plist')
    m.put('.config/chronos/jobs.json', '[{"id":"daily"}]')
    rmSync(tick)
    m.put('.chronos/timer-removed', '')
    expect(await m.a.schedulesOff()).toBe(true)
    expect(await m.a.restartScheduler()).toEqual({ ok: true, text: 'Your schedules are on again.' })
    expect([m.isLoaded(), existsSync(tick), await m.a.schedulesOff()]).toEqual([true, true, false])
    expect(readFileSync(join(m.home, '.config/chronos/jobs.json'), 'utf8')).toBe('[{"id":"daily"}]')
    rmSync(tick)
    m.record(m.checkout('other', 'v1'))
    expect(timerOut(m.env)).toBe(false)
  })

  test('launchctl refuses to load it (exit 14): the files are new, and it is not called updated', async () => {
    const m = realMac({ loaded: true, bootstrap: "echo 'Bootstrap failed: 5' >&2; exit 5" })
    const r = await m.a.restartScheduler()
    expect(schedulerCopy(m.env)?.state).toBe('current')
    expect(m.isLoaded()).toBe(false)
    expect(r.ok).toBe(false)
    expect(r.text).toContain('launchd would not load the scheduler: Bootstrap failed: 5')
    expect(r.text).toContain("The scheduler didn't finish updating (its installer stopped)")
  })
})

describe('a refresh that was put off', () => {
  function world() {
    const w = { pending: true, runs: 0, now: 1_000, job: 'running', finish: () => {} }
    const self = {
      updateRetry: { running: false, tries: 0, nextAt: 0 },
      now: () => w.now,
      gate: () => false,
      log: () => {},
      get lastGood() {
        return { schedules: [{ id: 'a', today: w.job }] }
      },
    }
    const chronos = {
      updatePending: () => w.pending,
      updateScheduler: () => {
        w.runs++
        return new Promise<{ how: 'not'; text: string }>((r) => {
          w.finish = () => r({ how: 'not', text: 'a job was running' })
        })
      },
    }
    const tick = async () => {
      retryUpdate.call(self as never, chronos)
      await Bun.sleep(0)
    }
    const done = async () => {
      w.finish()
      await Bun.sleep(0)
    }
    return { w, tick, done }
  }

  test('waits while a job runs, then runs at the next tick with no new release', async () => {
    const { w, tick } = world()
    await tick()
    expect(w.runs).toBe(0)
    w.job = 'ran'
    await tick()
    expect(w.runs).toBe(1)
  })
})
