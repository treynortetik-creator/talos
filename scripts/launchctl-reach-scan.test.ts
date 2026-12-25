// Which shipped files change a login session's launchd, and that each asks its guard (or an injected runner) first. A read-only
// scan, split from scripts/chronos-launchctl-reach.test.ts (whose installer runs are slow) so it can be gated on every file it reads.
// The bridge and the desktop app are scanned too (LAUNCHD-REACH-BRIDGE, #2077). Two shapes count as a call: launchctl next to its verb
// (a shell line, `run('launchctl', ['kickstart'`, Swift's `["/bin/launchctl", "kickstart"`), and, in a file that names launchctl, a
// runner given an argument list that starts with the verb (`ctl(['bootout', svc])`).
// gate-reads: install.sh kit/* apps/chronos/* scripts/install-*.sh apps/bridge/src/* apps/desktop/Sources/*
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const REPO = resolve(__dirname, '..')
// launchctl's verbs that change a login session (print and list only read it)
const VERBS = 'bootstrap|bootout|load|unload|submit|remove|kickstart|kill|enable|disable'
const CHANGES = new RegExp(`\\blaunchctl["']?[,\\s[]+["']?(${VERBS})\\b`)
const RUNNER = new RegExp(`\\w\\(\\[\\s*["'](${VERBS})["']`)
const shipped = execFileSync(
  'git',
  ['ls-files', 'install.sh', 'scripts/*.sh', 'kit', 'apps/chronos', 'apps/bridge/src', 'apps/desktop/Sources'],
  { cwd: REPO, encoding: 'utf8' },
)
  .trim()
  .split('\n')
  .filter(
    (f) =>
      !/(^|\/)(tests?|fixtures|launchd|ui\/static)\/|\/test-[^/]*$|\.test\.ts$|\.(md|json|plist|tmpl|svg|png)$/.test(f),
  )

const text = (f: string) => readFileSync(join(REPO, f), 'utf8')
/** The lines that run it: not a comment, not a message a person reads. */
const callers = (f: string) => {
  const all = text(f)
  const runner = /\blaunchctl\b/.test(all)
  return all
    .split('\n')
    .map((l) => l.trim())
    .filter(
      (l) =>
        (CHANGES.test(l) || (runner && RUNNER.test(l))) && !/^(#|\/\/|\*|\/\*|echo |say |\[ [^\]]*\] && echo )/.test(l),
    )
}

describe('which shipped files change launchd', () => {
  it('Chronos’s installer and uninstaller, the nightly installer and the kit’s uninstaller ask the guard first; the rest are named, each behind its runner', () => {
    expect(shipped.length).toBeGreaterThan(50)
    const found = shipped.filter((f) => callers(f).length > 0)
    // chronos_runlog.py's probe (a person's "try again") submits one, and asks pretend_home first: apps/chronos/tests/test_pretend_home.py
    // chronos_doctor.py only reads launchd (print, behind pretend_home); its one match is the fix text it shows a person, never a call.
    // Pin that exact line, so a real kickstart added to the doctor still turns this red.
    const RUNLOG = 'apps/chronos/lib/chronos_runlog.py'
    const DOCTOR = 'apps/chronos/lib/chronos_doctor.py'
    expect(callers(DOCTOR)).toEqual(['steps.append("Restart it: launchctl kickstart -k gui/$(id -u)/%s" % TICK_LABEL)'])
    const rl = text(RUNLOG)
    expect(rl.indexOf('C.pretend_home()')).toBeGreaterThan(0)
    expect(rl.indexOf('[launchctl, "submit"')).toBeGreaterThan(rl.indexOf('C.pretend_home()'))

    // The owner's Restart scheduler, the load after an update, and the look at a job's time: each asks notOwnHome (the TS twin of launchd-guard.sh) before its first
    // call, and reaches the real tools only past it. The bootstrap both share is a private helper, called from the first two alone.
    const RESTART = 'apps/bridge/src/schedules/restart-tick.ts'
    const rt = text(RESTART)
    const body = (head: string) => {
      const at = rt.indexOf(head)
      expect(at, head).toBeGreaterThan(0)
      return rt.slice(at, rt.indexOf('\n}\n', at))
    }
    const helper = body('\nasync function bootstrapTick(run: ToolRun,')
    const asking = ['loadTick', 'restartTick', 'startLook'].map((f) => body(`export async function ${f}(`))
    const reaches = [...callers(RESTART), 'bootstrapTick(', 'runTool\n']
    for (const fn of asking) {
      const guard = fn.indexOf('if (!o.run && notOwnHome(o.home)) return')
      expect(guard).toBeGreaterThan(0)
      expect(fn.search(/\brun\(/)).toBeGreaterThan(guard)
      for (const line of reaches) if (fn.includes(line)) expect(fn.indexOf(line), line).toBeGreaterThan(guard)
    }
    expect(callers(RESTART).length).toBeGreaterThan(0)
    for (const line of callers(RESTART))
      expect(
        [helper, ...asking].some((fn) => fn.includes(line)),
        line,
      ).toBe(true)
    const uses = (t: string) => t.split('bootstrapTick(').length - 1
    expect(uses(rt)).toBe(uses(helper) + uses(asking[0] ?? '') + uses(asking[1] ?? ''))
    expect(helper).not.toContain('runTool')
    expect(rt).not.toMatch(/export[^\n]*\bbootstrapTick\b/)

    // The app's helper restart: its one kickstart goes through the injected `run` (SuperviseAgentRunner's init).
    const HELPER = 'apps/desktop/Sources/TalosSupervisor/SuperviseAgentRunner.swift'
    expect(callers(HELPER)).toEqual([
      'let r = run(["/bin/launchctl", "kickstart", "-k", "gui/\\(uid)/\\(SuperviseAgent.label)"], nil, kickstartLimit)',
    ])

    // The bridge's own LaunchAgents (the supervisor's and the relay's install, off and restart): every call goes through `ctl`,
    // which is `deps.launchctl` when a test gives one, and the real launchctl (or a test's realLaunchctl) only past the home guard
    // (notOwnHome, as restart-tick). Each call is `ctl([`, apart from the fix texts a person reads, matched line by line.
    const OWN: Record<string, { ctl: string; guard: string[]; texts: RegExp[] }> = {
      'apps/bridge/src/supervisor/launchd.ts': {
        ctl: "const ctl = deps.launchctl ?? deps.realLaunchctl ?? ((a: readonly string[]) => runCtl(['launchctl', ...a]))",
        // one guard, before ctl exists: install and off return before any call (status only reads)
        guard: ["if (!deps.launchctl && sub !== 'status' && notOwnHome(userHome, realHome)) {"],
        texts: [
          /^const notLoaded = `The LaunchAgent is NOT loaded\. Load it with: launchctl bootstrap /,
          /^`talos-app supervise launchd: .* Move it by hand: take it off \(launchctl bootout\) once you no longer need that setting/,
        ],
      },
      'apps/bridge/src/relay-local-launchd.ts': {
        ctl: 'const ctl = deps.launchctl ?? deps.realLaunchctl ?? runLaunchctl',
        // the guard, then each method that changes launchd (start, stop) asks it first; `off` asks it before it unpublishes
        guard: [
          "!deps.launchctl && notOwnHome(deps.userHome ?? homedir(), deps.realHome ?? passwdHome() ?? '')",
          'async start(text, o) {\n      const no = refused()',
          'async stop(dataDir, envFile) {\n      const no = refused()',
        ],
        texts: [/^`The LaunchAgent is NOT loaded, so the relay is not running\. Load it with: launchctl bootstrap /],
      },
    }
    for (const [f, o] of Object.entries(OWN)) {
      expect(text(f), f).toContain(o.ctl)
      for (const g of o.guard) expect(text(f), f).toContain(g)
      expect(text(f).indexOf(o.guard[0] as string), f).toBeLessThan(text(f).indexOf(o.ctl))
      const lines = callers(f)
      const calls = lines.filter((l) => /^(const|let) \w+ = await ctl\(\[|^\w+ = await ctl\(\[/.test(l))
      expect(calls.length, f).toBeGreaterThan(0)
      const rest = lines.filter((l) => !calls.includes(l))
      expect(rest.length, `${f}: ${rest.join(' | ')}`).toBe(o.texts.length)
      for (const [i, re] of o.texts.entries()) expect(rest[i], f).toMatch(re)
    }
    // relay-local.ts passes no launchctl (absent = the real one, behind the guard), and its `off` asks the guard before it unpublishes
    const relay = text('apps/bridge/src/relay-local.ts')
    expect(relay).not.toMatch(/\blaunchctl: /)
    expect(relay.indexOf('const no = be.refused?.()')).toBeGreaterThan(0)
    expect(relay.indexOf('const no = be.refused?.()')).toBeLessThan(
      relay.indexOf('const un = await unpublish(deps, portOf())'),
    )
    // (R2-2) one real runner each: a second `runCtl(['launchctl'` would be a call that skips deps.launchctl
    for (const f of Object.keys(OWN)) expect(text(f).match(/runCtl\(\['launchctl'/g), f).toHaveLength(1)

    // Fix texts in files that make no call at all.
    const HEALTH = 'apps/bridge/src/schedules/health-issues.ts'
    expect(callers(HEALTH)).toHaveLength(1)
    expect(callers(HEALTH)[0]).toMatch(
      /^mac: `1\. Check the Mac is awake\. .* if it is loaded but stuck: \\`launchctl kickstart -k gui\/\$\(id -u\)\/io\.github\.chronos\.tick\\`\.`,$/,
    )

    // The bridge's doctor only reads launchd (print, print-disabled); its one match tells a person how to turn the timer on.
    const TIMER_DOCTOR = 'apps/bridge/src/doctor-scheduler.ts'
    expect(callers(TIMER_DOCTOR)).toHaveLength(1)
    expect(callers(TIMER_DOCTOR)[0]).toMatch(
      /^detail: `\$\{jobs\}, but the scheduler's timer is turned off in launchd, .* Turn it on with: launchctl enable /,
    )

    const named = [RUNLOG, DOCTOR, RESTART, HELPER, HEALTH, TIMER_DOCTOR, ...Object.keys(OWN)]
    const GUARDED = [
      'apps/chronos/install.sh',
      'apps/chronos/uninstall.sh',
      'kit/uninstall.sh',
      'scripts/ci-nightly-install.sh',
    ]
    expect(found.filter((f) => !named.includes(f)).sort()).toEqual(GUARDED)
    // an agent folder has no apps/chronos beside its kit, so the kit carries the guard: the very same file
    expect(text('kit/scripts/launchd-guard.sh')).toBe(text('apps/chronos/launchd-guard.sh'))
    for (const f of GUARDED) {
      const t = text(f)
      const guard = t.indexOf('chronos_launchd_refused')
      expect(guard, f).toBeGreaterThan(0)
      for (const line of callers(f)) expect(t.indexOf(line), `${f}: ${line}`).toBeGreaterThan(guard)
    }
  })

  it('the runner shape is seen: a new ctl([...]) call in a file that names launchctl counts, and a comment does not', () => {
    expect(RUNNER.test("const r = await ctl(['bootout', svc])")).toBe(true)
    expect(RUNNER.test("x = await ctl(['print', svc])")).toBe(false)
    expect(CHANGES.test("run('launchctl', ['kickstart', '-k', target])")).toBe(true)
    expect(CHANGES.test('let r = run(["/bin/launchctl", "kickstart", "-k", x], nil, 5)')).toBe(true)
  })
})
