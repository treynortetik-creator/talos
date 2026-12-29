// scripts/live-fence.sh against a fake HOME with launchctl and pgrep stubs on PATH. Nothing here runs the real launchctl or
// touches the real Talos install.

import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'live-fence.sh')
const RT = dirname(process.execPath) // where node is: the fence reads desktop.json with bun or node, never python
const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})

type Opt = { loaded?: boolean; marker?: boolean; env?: Record<string, string> }
function rig(o: Opt = {}) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'lfence-')) // no link in the path: a case-changed spelling of it cannot be followed through one
  made.push(root)
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  const wt = join(root, 'wt')
  const st = join(root, 'state') // the stubs read these files, so a test can change the "machine" mid-run
  for (const d of [home, bin, wt, st, join(home, 'Library/Application Support/Talos'), join(home, '.config/talos/app')])
    mkdirSync(d, { recursive: true })
  writeFileSync(join(home, 'Library/Application Support/Talos/desktop.json'), '{"secret":"do-not-print"}')
  spawnSync('git', ['init', '-q'], { cwd: wt })
  if (o.marker) writeFileSync(join(wt, '.git/talos-live'), 'a'.repeat(40))
  if (o.loaded) writeFileSync(join(st, 'pid'), '4242')
  writeFileSync(
    join(st, 'children'),
    '4243 bun apps/bridge/src/cli.ts supervise\n4300 claude --output-format stream-json\n',
  )
  writeFileSync(
    join(bin, 'launchctl'),
    `#!/bin/sh\necho "launchctl $*" >> "${st}/launchctl.log"\n[ "$1" = list ] || exit 9\n[ -f "${st}/pid" ] || exit 113\nprintf '{\\n\\t"PID" = %s;\\n}\\n' "$(cat "${st}/pid")"\n`,
  )
  writeFileSync(
    join(bin, 'pgrep'),
    `#!/bin/sh\nfor a in "$@"; do [ "$a" = -x ] && { [ -f "${st}/dialog" ] && echo 777; [ -f "${st}/dialog" ]; exit; }; done\nfor a in "$@"; do pat="$a"; done\ngrep -E "$pat" "${st}/children" | cut -d' ' -f1\n`,
  )
  for (const f of ['launchctl', 'pgrep']) chmodSync(join(bin, f), 0o755)
  const run = (cmd: string[], env: Record<string, string> = {}) =>
    spawnSync('bash', [SCRIPT, '--', ...cmd], {
      cwd: wt,
      encoding: 'utf8',
      env: { PATH: `${bin}:${RT}:/usr/bin:/bin`, HOME: home, TALOS_LIVE_CLONE: join(root, 'none'), ...o.env, ...env },
    })
  return { root, home, wt, st, bin, run }
}

describe('live-fence.sh', () => {
  it('live (launchd loaded): refuses the real home, the bridge flag, worker vars and GUI tests; the command never runs', () => {
    const r = rig({ loaded: true })
    const marker = join(r.root, 'ran')
    const cases: Record<string, string>[] = [
      { TALOS_APP_HOME: join(r.home, '.config/talos/app') },
      { TALOS_APP_HOME: join(r.home, '.config/talos/app/') },
      { TALOS_HOME: join(r.home, 'Library/Application Support/Talos') },
      { TALOS_APP_BRIDGE: '1' },
      { TALOS_APP_WORKER_NONCE: 'abc' },
      { TALOS_APP_WORKER_THREAD: 'talos' },
      { TALOS_GUI_TESTS: '1' },
    ]
    for (const env of cases) {
      const x = r.run(['touch', marker], env)
      expect(x.status, JSON.stringify(env)).toBe(65)
      expect(x.stderr).toContain('REFUSED')
      expect(existsSync(marker)).toBe(false)
    }
  })

  it('refuses spellings of the real home: app/., app//, .., other case, a symlink; and a custom home named in desktop.json', () => {
    const r = rig({ loaded: true })
    const app = join(r.home, '.config/talos/app')
    symlinkSync(app, join(r.root, 'link'))
    for (const v of [
      `${app}/.`,
      `${app}//`,
      `${app}/x/..`,
      app.toUpperCase(),
      join(r.root, 'link'),
      '~/.config/talos/app',
    ]) {
      const x = r.run(['true'], { TALOS_APP_HOME: v, HOME: r.home })
      expect(x.status, v).toBe(65)
    }
    const custom = join(r.root, 'custom-live')
    mkdirSync(custom)
    writeFileSync(
      join(r.home, 'Library/Application Support/Talos/desktop.json'),
      JSON.stringify({ env: { TALOS_APP_HOME: custom } }),
    )
    expect(r.run(['true'], { TALOS_APP_HOME: `${custom}/.` }).status).toBe(65)
    expect(r.run(['true'], { TALOS_APP_HOME: join(r.root, 'other') }).status).toBe(0)
  })
})
