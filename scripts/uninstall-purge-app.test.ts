// `kit/uninstall.sh --purge-app` and what the app leaves outside its folder: the login jobs that would be started again on a deleted
// folder, and the Keychain items. A temp HOME and a private PATH; launchctl is a stand-in that keeps its state in files, never the real one.
// gate-reads: kit/* apps/chronos/launchd-guard.sh apps/bridge/src/* apps/desktop/Sources/* apps/desktop/Resources/Info.plist.template
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { REPO, type Sandbox, sandbox, which } from './root-install-harness.ts'
import { runAsync } from './run-async.ts'

const KIT = join(REPO, 'kit')
const HELPER = 'com.talos.supervise'
const RELAY = 'com.talos.relay-local'
const STAND_IN = 'com.talos.fleet-supervise'

type World = Sandbox & { app: string; agents: string; state: string }

function world(): World {
  const sb = sandbox()
  symlinkSync(which('rmdir') as string, join(sb.bin, 'rmdir'))
  const app = join(sb.home, '.config', 'talos', 'app')
  const agents = join(sb.home, 'Library', 'LaunchAgents')
  const state = join(sb.root, 'launchd')
  for (const d of [app, agents, state, join(sb.agent, '.claude')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(sb.agent, '.claude', 'settings.json'), '{}')
  writeFileSync(join(app, 'bridge.env'), 'TALOS_APP_RELAY_URL=https://relay.example.com\n')
  // state/<label> is what `print` shows while the job is loaded; state/bootout-exit makes bootout answer that; state/linger is how many
  // more prints still show a job that was booted out (launchd lists it until its process ends)
  rmSync(join(sb.bin, 'launchctl'), { force: true })
  writeFileSync(
    join(sb.bin, 'launchctl'),
    `#!/bin/sh
echo "launchctl $*" >> "${sb.log}"
job="${state}/\${2##*/}"
case "$1" in
  print)
    [ -f "$job" ] || { echo "Could not find service" >&2; exit 113; }
    cat "$job"
    if [ -f "$job.going" ]; then n=$(cat "$job.going"); [ "$n" -le 1 ] && rm -f "$job" "$job.going" || echo $((n-1)) > "$job.going"; fi ;;
  bootout)
    [ -f "${state}/stuck" ] && exit 5
    if [ -f "${state}/linger" ]; then cp "${state}/linger" "$job.going"; exit 36; fi
    rm -f "$job" ;;
esac
`,
  )
  chmodSync(join(sb.bin, 'launchctl'), 0o755)
  return { ...sb, app, agents, state }
}

const xml = (s: string) => s.replaceAll('&', '&amp;')
const plistOf = (label: string, env: Record<string, string>) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>${label}</string>
<!-- Only paths live in this file. -->
<key>EnvironmentVariables</key><dict>${Object.entries(env)
  .map(([k, v]) => `<key>${k}</key><string>${xml(v)}</string>`)
  .join('')}</dict>
<key>RunAtLoad</key><true/></dict></plist>
`
const plistPath = (w: World, label: string) => join(w.agents, `${label}.plist`)
const setPlist = (w: World, label: string, env: Record<string, string>) =>
  writeFileSync(plistPath(w, label), plistOf(label, env))
/** The job as `launchctl print` shows it. */
const load = (w: World, label: string, env: Record<string, string>) =>
  writeFileSync(
    join(w.state, label),
    `gui/501/${label} = {\n\tpath = ${plistPath(w, label)}\n\tstate = running\n\tinherited environment = {\n\t\tTALOS_APP_HOME => /elsewhere\n\t}\n\n\tenvironment = {\n${Object.entries(
      env,
    )
      .map(([k, v]) => `\t\t${k} => ${v}\n`)
      .join('')}\t\tXPC_SERVICE_NAME => ${label}\n\t}\n\n\tpid = 4242\n}\n`,
  )
const isLoaded = (w: World, label: string) => existsSync(join(w.state, label))
const helper = (w: World, home = w.app) => {
  setPlist(w, HELPER, { TALOS_APP_HOME: home, TALOS_SUPERVISE_APP: '1' })
  load(w, HELPER, { TALOS_APP_HOME: home, TALOS_SUPERVISE_APP: '1' })
}
const calls = (w: World) => readFileSync(w.log, 'utf8')
const changes = (w: World) =>
  calls(w)
    .split('\n')
    .filter((l) => l.startsWith('launchctl ') && !l.startsWith('launchctl print '))

/** The uninstaller, beside the file's other tests: each has a pretend home of its own. */
const sh = async (argv: string[], env: Record<string, string>) => {
  const r = await runAsync(argv, { env })
  return { code: r.code, out: r.all.replaceAll('\r', '') }
}
function uninstall(w: World, o: { answer?: string; args?: string[]; env?: Record<string, string> } = {}) {
  return sh(
    [
      'python3',
      ...[join(KIT, 'scripts', 'fixtures', 'tty-run.py'), '--timeout', '90', '--send', o.answer ?? 'purge-app', '--'],
      ...['bash', join(KIT, 'uninstall.sh'), '--agent-dir', w.agent, ...(o.args ?? ['--purge-app'])],
    ],
    { PATH: w.bin, HOME: w.home, PYTHONDONTWRITEBYTECODE: '1', ...o.env },
  )
}

describe.concurrent('kit/uninstall.sh --purge-app: login jobs', () => {
  it('stops the background helper and removes its plist before the data goes', async () => {
    const w = world()
    helper(w)
    const r = await uninstall(w)
    expect(r.code, r.out).toBe(0)
    expect(isLoaded(w, HELPER), r.out).toBe(false)
    expect(existsSync(plistPath(w, HELPER))).toBe(false)
    expect(existsSync(w.app)).toBe(false)
    expect(r.out).toContain('stopped the background helper (com.talos.supervise)')
    expect(r.out.indexOf('stopped the background helper')).toBeLessThan(r.out.indexOf("removed app (the app's data)"))
    expect(r.out).toContain('Done.')
  })

  it('waits for a helper that takes a moment to end', async () => {
    const w = world()
    helper(w)
    writeFileSync(join(w.state, 'linger'), '2\n')
    const r = await uninstall(w)
    expect(r.code, r.out).toBe(0)
    expect(isLoaded(w, HELPER)).toBe(false)
    expect(existsSync(w.app)).toBe(false)
  })

  it('finds a helper left behind by an earlier purge: only a plist, or only the loaded job', async () => {
    for (const left of ['plist', 'job']) {
      const w = world()
      helper(w)
      rmSync(join(w.home, '.config'), { recursive: true })
      rmSync(left === 'plist' ? join(w.state, HELPER) : plistPath(w, HELPER))
      const r = await uninstall(w)
      expect(r.code, r.out).toBe(0)
      expect(isLoaded(w, HELPER), left).toBe(false)
      expect(existsSync(plistPath(w, HELPER)), left).toBe(false)
    }
  })

  it('keeps the data, the plist and the exit code honest when the helper will not stop', async () => {
    const w = world()
    helper(w)
    writeFileSync(join(w.home, '.config', 'talos', 'brand.json'), '{}')
    writeFileSync(join(w.state, 'stuck'), '')
    const r = await uninstall(w)
    expect(r.code, r.out).toBe(1)
    expect(existsSync(join(w.app, 'bridge.env'))).toBe(true)
    expect(existsSync(join(w.home, '.config', 'talos', 'brand.json'))).toBe(true)
    expect(existsSync(plistPath(w, HELPER))).toBe(true)
    expect(r.out).toContain('talos-app supervise launchd off')
    expect(r.out).not.toContain('Done.')
    expect(r.out).not.toContain('delete-generic-password')
  })

  it('leaves a helper that serves another Talos folder alone, and says so', async () => {
    const w = world()
    const other = join(w.home, 'ours unknown', 'second') // words the script uses for its own answers
    helper(w, other)
    const r = await uninstall(w)
    expect(r.code, r.out).toBe(0)
    expect(changes(w)).toEqual([])
    expect(existsSync(plistPath(w, HELPER))).toBe(true)
    expect(r.out).toContain(`kept ${HELPER}: it serves another Talos folder (${other})`)
    expect(existsSync(w.app)).toBe(false)
  })

  it('goes by what runs, not only by the file: this folder’s job is stopped, another folder’s plist stays', async () => {
    const w = world()
    helper(w)
    setPlist(w, HELPER, { TALOS_APP_HOME: join(w.home, 'second') })
    const r = await uninstall(w)
    expect(r.code, r.out).toBe(0)
    expect(isLoaded(w, HELPER)).toBe(false)
    expect(existsSync(plistPath(w, HELPER))).toBe(true)
  })

  it('refuses when it cannot tell whose helper it is', async () => {
    const w = world()
    writeFileSync(plistPath(w, HELPER), 'not a plist')
    const r = await uninstall(w)
    expect(r.code, r.out).toBe(1)
    expect(changes(w)).toEqual([])
    expect(existsSync(w.app)).toBe(true)
    expect(existsSync(plistPath(w, HELPER))).toBe(true)
    expect(r.out).toContain('could not tell which Talos folder it serves')
  })

  it('stops a relay that runs on this Mac from the same folder, and names its published address', async () => {
    const w = world()
    const env = { DATA_DIR: join(w.app, 'relay-local', 'data') }
    mkdirSync(env.DATA_DIR, { recursive: true })
    setPlist(w, RELAY, env)
    load(w, RELAY, env)
    const r = await uninstall(w)
    expect(r.code, r.out).toBe(0)
    expect(isLoaded(w, RELAY)).toBe(false)
    expect(existsSync(plistPath(w, RELAY))).toBe(false)
    expect(r.out).toContain('tailscale serve status')
    expect(existsSync(w.app)).toBe(false)
  })

  it('never touches a helper the owner made by hand: it is named and the data stays', async () => {
    const w = world()
    setPlist(w, STAND_IN, { TALOS_APP_HOME: w.app })
    load(w, STAND_IN, { TALOS_APP_HOME: w.app })
    const r = await uninstall(w)
    expect(r.code, r.out).toBe(1)
    expect(changes(w)).toEqual([])
    expect(existsSync(plistPath(w, STAND_IN))).toBe(true)
    expect(existsSync(w.app)).toBe(true)
    expect(r.out).toContain('Talos did not make it')
  })

  it('without --purge-app, or with a wrong answer, launchd is not even asked', async () => {
    for (const o of [{ args: [] as string[] }, { answer: 'no' }]) {
      const w = world()
      helper(w)
      const r = await uninstall(w, o)
      expect(r.code, r.out).toBe(o.args ? 0 : 1)
      expect(calls(w)).not.toContain('launchctl')
      expect(isLoaded(w, HELPER)).toBe(true)
      expect(existsSync(plistPath(w, HELPER))).toBe(true)
      expect(existsSync(w.app)).toBe(true)
    }
  })

  it('a HOME that is not the user’s own never reaches the system launchctl', async () => {
    const w = world()
    helper(w)
    const real = join(w.root, 'real-home')
    mkdirSync(real)
    const r = await uninstall(w, {
      env: {
        CHRONOS_TEST_MODE: '1',
        CHRONOS_SYSTEM_LAUNCHCTL: join(w.bin, 'launchctl'),
        CHRONOS_REAL_HOME: real,
      },
    })
    expect(r.code, r.out).toBe(1)
    expect(calls(w)).not.toContain('launchctl')
    expect(existsSync(plistPath(w, HELPER))).toBe(true)
    expect(existsSync(w.app)).toBe(true)
  })

  it('without a launchctl to ask, a helper that is set up is never taken for a stopped one', async () => {
    const w = world()
    helper(w)
    rmSync(join(w.bin, 'launchctl'))
    const r = await uninstall(w)
    expect(r.code, r.out).toBe(1)
    expect(r.out).toContain('launchctl was not found')
    expect(existsSync(plistPath(w, HELPER))).toBe(true)
    expect(existsSync(w.app)).toBe(true)
  })

  it('the kit’s home guard is the scheduler’s, byte for byte', async () => {
    const at = (p: string) => readFileSync(join(REPO, p), 'utf8')
    for (const copy of ['_launchd_guard.sh', 'launchd-guard.sh'])
      expect(at(`kit/scripts/${copy}`), copy).toBe(at('apps/chronos/launchd-guard.sh'))
  })
})

describe.concurrent('kit/uninstall.sh --purge-app: the Mac app opening at login', () => {
  const LOGIN = 'app.talos.desktop'
  // what LoginItemPlan.launchAgentPlist writes: the program and RunAtLoad, and no Talos folder at all
  const loginPlist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>Label</key><string>${LOGIN}</string><key>ProcessType</key><string>Interactive</string>
<key>ProgramArguments</key><array><string>/Applications/Talos.app/Contents/MacOS/Talos</string></array>
<key>RunAtLoad</key><true/></dict></plist>
`
  const NAMED = 'Talos.app is set to open at every login'

  it(
    'names the file that opens the app at login, with or without a helper, whatever is in it, and leaves it',
    async () => {
      const makes: Record<string, (w: World) => void> = {
        'the app alone': (w) => writeFileSync(plistPath(w, LOGIN), loginPlist),
        'the app and a helper': (w) => {
          helper(w)
          writeFileSync(plistPath(w, LOGIN), loginPlist)
        },
        'a file that does not read as a plist': (w) => writeFileSync(plistPath(w, LOGIN), 'not a plist'),
        'a link to a file that is gone': (w) => symlinkSync(join(w.home, 'gone.plist'), plistPath(w, LOGIN)),
        'no app data left (a second run)': (w) => {
          rmSync(join(w.home, '.config'), { recursive: true })
          writeFileSync(plistPath(w, LOGIN), loginPlist)
        },
      }
      for (const [name, make] of Object.entries(makes)) {
        const w = world()
        make(w)
        const r = await uninstall(w)
        expect(r.code, `${name}: ${r.out}`).toBe(0)
        const line = r.out.split('\n').find((l) => l.includes(NAMED))
        expect(line, `${name}: ${r.out}`).toContain(plistPath(w, LOGIN))
        expect(line).toContain('"Open Talos when I log in"')
        expect(readdirSync(w.agents), name).toEqual([`${LOGIN}.plist`])
        expect(calls(w)).not.toContain(LOGIN)
        expect(existsSync(w.app), name).toBe(false)
      }
    },
    scaled(60_000),
  )

  it('names it when a helper would not stop, too', async () => {
    const w = world()
    helper(w)
    writeFileSync(join(w.state, 'stuck'), '')
    writeFileSync(plistPath(w, LOGIN), loginPlist)
    const r = await uninstall(w)
    expect(r.code, r.out).toBe(1)
    expect(r.out).toContain(NAMED)
  })

  it('without that file it claims none, and still says where macOS keeps the other kind of login item', async () => {
    const w = world()
    const r = await uninstall(w)
    expect(r.code, r.out).toBe(0)
    expect(r.out).not.toContain(NAMED)
    expect(r.out).toContain('System Settings > General > Login Items')
  })

  it('says nothing of it without --purge-app', async () => {
    const w = world()
    writeFileSync(plistPath(w, LOGIN), loginPlist)
    const r = await uninstall(w, { args: [] })
    expect(r.code, r.out).toBe(0)
    expect(r.out).not.toContain(NAMED)
    expect(r.out).not.toContain('Login Items')
  })
})

describe.concurrent('kit/uninstall.sh --purge-app: Keychain items', () => {
  it('names every item Talos makes, this folder’s own ones included, and deletes none', async () => {
    const w = world()
    writeFileSync(join(w.bin, 'security'), `#!/bin/sh\necho "security $*" >> "${w.log}"\nexit 44\n`)
    chmodSync(join(w.bin, 'security'), 0o755)
    const hash = createHash('sha256').update(realpathSync(w.app)).digest('hex').slice(0, 16)
    const r = await uninstall(w)
    expect(r.code, r.out).toBe(0)
    expect(calls(w)).not.toContain('security')
    const line = r.out.split('\n').find((l) => l.includes('delete-generic-password')) as string
    const named = (/for s in (.*?); do/.exec(line)?.[1] ?? '').split(' ')

    // the names as the code that writes them spells them
    const src = (p: string) => readFileSync(join(REPO, p), 'utf8')
    const one = (p: string, re: RegExp) => {
      const m = re.exec(src(p))?.[1]
      expect(m, `${p} ${re}`).toBeTruthy()
      return m as string
    }
    const bridge = 'apps/bridge/src'
    const perHome = [
      one(`${bridge}/peer/records.ts`, /PEER_SECRET_SERVICE = '([^']+)'/),
      one(`${bridge}/relay/files.ts`, /RAILWAY_SERVICE = '([^']+)'/),
      one(`${bridge}/slack-bots.ts`, /SLACK_BOT_SERVICE = '([^']+)'/),
      one(`${bridge}/nyx-signin.ts`, /const SERVICE = '([^']+)'/),
    ]
    const swift = join(REPO, 'apps/desktop/Sources/TalosDesktopCore')
    const app = readdirSync(swift)
      .filter((f) => f.endsWith('.swift'))
      .flatMap((f) =>
        [...readFileSync(join(swift, f), 'utf8').matchAll(/static let service = "([^"]+)"/g)].map((m) => m[1]),
      )
    expect(app.length).toBeGreaterThan(3)
    const shared = one(`${bridge}/apps/keychain.ts`, /KEYCHAIN_SERVICE = '([^']+)'/)
    expect(named.sort()).toEqual([shared, ...app, ...perHome, ...perHome.map((s) => `${s}.${hash}`)].sort())

    // the printed command is one a shell runs as meant: only these names, until each is gone
    const ran = spawnSync('bash', ['-c', line], { encoding: 'utf8', env: { PATH: w.bin } })
    expect(ran.status, ran.stderr).toBe(0)
    expect(calls(w).match(/security delete-generic-password -s /g)).toHaveLength(named.length)
  })
})
