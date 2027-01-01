import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { desktopJsonPath } from '../src/app-managed.ts'
import { syncGuards } from '../src/guards/own-check.ts'
import { buildOwnConfig, ownDecision } from '../src/guards/own-rules.ts'
import { tmp } from './apps/helpers.ts'

const userHome = tmp('own-check-')
const home = join(userHome, '.config/talos/app')
for (const d of [home, join(desktopJsonPath(userHome), '..')]) mkdirSync(d, { recursive: true })

test("Talos's own keys, switches and schedules are closed, a person's work is not", () => {
  const cfg = buildOwnConfig({
    home,
    checkout: join(userHome, 'code'),
    claudeHome: join(userHome, '.claude'),
    userHome,
  })
  const no = (command: string) => ownDecision({ tool_name: 'Bash', tool_input: { command }, cwd: userHome }, cfg)
  const inside = ['cat ~/.config/talos/app/bridge.*', 'cd .config/talos/app && rm config.json', 'talos-app enroll']
  const outside = [`echo 1 > "${desktopJsonPath(userHome)}"`, 'bash -c "echo > ~/.config/chronos/jobs.json"']
  const fed = ['chronos api apply < a', "python3 - <<'E'\nopen('$HOME/.config/chronos/jobs.json', 'w').write('')\nE"]
  for (const c of [...inside, ...outside, ...fed]) expect(no(c), c).toHaveProperty('deny')
  expect(no('chronos api disable a')).toHaveProperty('ask')
  const work = ['bash install.sh', 'claude plugin install x', 'talos-app peer link', 'mv guards.json signin.json ~/']
  for (const c of [...work, 'cat ~/.config/chronos/jobs.json', '~/.local/share/chronos/bin/chronos run a'])
    expect(no(c), c).toBeUndefined()
})

test('the switch puts the check there and takes it away; a Mac without the key keeps what it has', () => {
  const sync = (own_check?: boolean, bun = process.execPath) => {
    writeFileSync(desktopJsonPath(userHome), JSON.stringify({ own_check }))
    const out: string[] = []
    syncGuards({ home, userHome, claudeHome: userHome, bun }, { out: (l) => out.push(l), err: () => {} })
    return out.join().replace('guards refresh: ', '')
  }
  const steps = [sync(), sync(true), sync(), sync(undefined, '/other/bun'), sync(false)]
  expect(steps).toEqual(['refused not-installed', 'changed rules', 'unchanged', 'changed bun', 'changed settings'])
})
