// The two lead profiles (docs/OPTION-C.md "Leads and the fence"). LIGHT is the default: the deny rules (the agent folder,
// ~/.claude*, the whole Talos home, the vault, --protect and the credential folders), no OS
// sandbox, SendMessage allowed. `--sandbox` is the opt-in profile: the same rules plus the locked OS sandbox, the cache
// variables and SendMessage denied. A re-run keeps the profile and never weakens; `lead check` accepts both and says plainly
// what each does not stop. The MCP choice is the thread's one allow list (session_opts.mcp_allow), not a deny list.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import { paths } from '../src/config.ts'
import { cmdLead } from '../src/lead/cli.ts'

const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = (p: string) => {
  const d = mkdtempSync(join(realpathSync(tmpdir()), p))
  made.push(d)
  return d
}

function setup() {
  const talosHome = tmp('lp-home-')
  const agentDir = tmp('lp-agent-')
  writeFileSync(join(agentDir, '.talos-version'), '1')
  const base = tmp('lp-base-')
  const cfgPath = paths(talosHome).configJson
  writeFileSync(
    cfgPath,
    JSON.stringify({
      ...defaultConfig,
      threads: [
        ...(defaultConfig as { threads: unknown[] }).threads,
        {
          id: 'trip',
          name: 'Trip',
          kind: 'agent',
          order: 9,
          notify: 'all',
          archived: false,
          created_at: '2026-01-01T00:00:00.000Z',
        },
      ],
    }),
  )
  const lines: string[] = []
  const io = { out: (l: string) => lines.push(l), err: (l: string) => lines.push(`ERR ${l}`), isTerminal: true }
  const claudeDir = join(base, '.claude')
  const dir = join(base, 'leads', 'trip')
  const run = (args: string[]) =>
    cmdLead({ home: talosHome } as never, args, io, { home: base, claudeDir, agentDir, pathDirs: [] })
  const init = (...flags: string[]) => run(['init', 'trip', '--folder', dir, ...flags])
  const settings = () => JSON.parse(readFileSync(join(dir, '.claude/settings.json'), 'utf8'))
  const marker = () => JSON.parse(readFileSync(join(dir, '.talos-lead'), 'utf8'))
  const trip = () =>
    (
      JSON.parse(readFileSync(cfgPath, 'utf8')) as {
        threads: Array<{ id: string; session_opts?: Record<string, unknown> }>
      }
    ).threads.find((t) => t.id === 'trip')
  const out = () => lines.join('\n')
  const edit = (
    change: (s: { env: Record<string, string>; permissions: { deny: string[] }; [k: string]: unknown }) => void,
  ) => {
    const s = settings()
    change(s)
    writeFileSync(join(dir, '.claude/settings.json'), JSON.stringify(s))
  }
  return { talosHome, agentDir, base, dir, lines, run, init, settings, marker, trip, out, edit, claudeDir }
}

const SECRETS = ['.ssh', '.config/gh', '.aws', '.npmrc', '.netrc']

describe('lead init: the light profile is the default', () => {
  test('the credential folders are read-denied (and written-denied): ~/.ssh, ~/.config/gh, ~/.aws, ~/.npmrc, ~/.netrc', () => {
    const s = setup()
    s.init('--agent-dir', s.agentDir)
    const d = s.settings().permissions.deny as string[]
    for (const p of SECRETS)
      for (const tool of ['Read', 'Edit']) {
        expect(d, `${tool} ${p}`).toContain(`${tool}(/${join(s.base, p)}/**)`)
        expect(d, `${tool} ${p} bare`).toContain(`${tool}(/${join(s.base, p)})`)
      }
    expect(s.marker().protect).toEqual(expect.arrayContaining(SECRETS.map((p) => join(s.base, p))))
  })
  test('the browser and screen tools can never be picked, and a connector is refused with the reason', () => {
    const s = setup()
    expect(s.init('--agent-dir', s.agentDir, '--mcp', 'claude-in-chrome')).toBe(2)
    s.lines.length = 0
    expect(s.init('--agent-dir', s.agentDir, '--mcp', 'github,claude.ai Gmail')).toBe(2)
    expect(s.trip()?.session_opts).toBeUndefined() // nothing was written
  })
})

describe('lead init: re-runs keep the profile and never weaken', () => {
  test('a re-run with no flag keeps light as light and a sandbox as a sandbox', () => {
    const s = setup()
    s.init('--agent-dir', s.agentDir)
    s.init('--agent-dir', s.agentDir)
    expect(s.settings().sandbox).toBeUndefined()
    const t = setup()
    t.init('--agent-dir', t.agentDir, '--sandbox')
    t.init('--agent-dir', t.agentDir)
    expect(t.settings().sandbox).toEqual({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false })
    expect(t.settings().permissions.deny).toContain('SendMessage')
    expect(t.marker().profile).toBe('sandbox')
  })
  test("the owner's extra env, deny rules and keys survive", () => {
    const s = setup()
    s.init('--agent-dir', s.agentDir)
    s.edit((st) => {
      st.env.MY_VAR = '1'
      st.permissions.deny.push('Bash(rm -rf*)')
      st.model = 'sonnet'
    })
    s.init('--agent-dir', s.agentDir)
    const st = s.settings()
    expect(st.env.MY_VAR).toBe('1')
    expect(st.permissions.deny).toContain('Bash(rm -rf*)')
    expect(st.model).toBe('sonnet')
  })
  test('removed fence rules (and the sandbox of a sandbox lead) come back', () => {
    const s = setup()
    s.init('--agent-dir', s.agentDir, '--sandbox')
    s.edit((st) => {
      st.permissions.deny = st.permissions.deny.filter((r: string) => !r.includes('.ssh') && r !== 'SendMessage')
      st.sandbox = { enabled: false }
    })
    s.init('--agent-dir', s.agentDir)
    const st = s.settings()
    expect(st.sandbox.enabled).toBe(true)
    expect(st.permissions.deny).toContain('SendMessage')
    expect(st.permissions.deny).toContain(`Read(/${join(s.base, '.ssh')}/**)`)
  })
})
