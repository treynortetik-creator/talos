// The lead's settings.json: the OS sandbox switched on and locked, whole-root deny rules (the sandbox turns them into
// kernel-enforced read and write limits), connectors off including the owner's own MCP servers, and the two hooks.
// Fictional paths only.
import { describe, expect, test } from 'bun:test'
import { LEAD_BOARD_MAX, LEAD_DENIED_TOOLS, leadSettings, mergeLeadSettings } from '../src/lead/settings.ts'

const opts = {
  profile: 'sandbox' as const,
  agentDir: '/home/alex/My-Agent',
  talosHome: '/home/alex/.talos-app',
  home: '/home/alex',
  claudeDir: '/home/alex/.claude',
}
const deny = (extra = {}) => leadSettings({ ...opts, ...extra }).permissions.deny

describe('leadSettings: deny rules for whole roots', () => {
  test('a root that is not absolute is refused, so the fence never points at nothing', () => {
    expect(() => leadSettings({ ...opts, agentDir: 'my-agent' })).toThrow(/absolute/)
    expect(() => leadSettings({ ...opts, talosHome: '' })).toThrow(/absolute/)
    expect(() => leadSettings({ ...opts, protect: ['rel/dir'] })).toThrow(/absolute/)
  })

  test('the lower-case spelling is denied too, where it differs (a Mac disk takes either)', () => {
    expect(deny()).toContain('Read(//home/alex/my-agent/**)')
  })
})

describe('leadSettings: MCP servers (the Mac app applies the thread allow list)', () => {
  test('only the browser and screen servers are denied by name; connectors are switched off by the setting; talos-app never is', () => {
    for (const profile of ['light', 'sandbox'] as const) {
      const s = leadSettings({ ...opts, profile })
      for (const r of ['mcp__claude-in-chrome__*', 'mcp__computer-use__*']) expect(s.permissions.deny, r).toContain(r)
      expect(s.permissions.deny.filter((r) => r.startsWith('mcp__')).sort()).toEqual([
        'mcp__claude-in-chrome__*',
        'mcp__computer-use__*',
      ])
      expect(s.disableClaudeAiConnectors).toBe(true)
      expect(s.env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe('false')
      expect(s.enableAllProjectMcpServers).toBe(false)
      expect('disabledMcpjsonServers' in s).toBe(false)
    }
  })
})

// Edit( ) covers Write, NotebookEdit and MultiEdit: Claude Code matches no other tool name in a path rule
const EDITORS = ['Edit']

describe('leadSettings: autostart and exec paths are closed to the file tools', () => {
  test('a file gets its exact path, a folder gets /** and the bare path; Edit (so Write and NotebookEdit too); never Read', () => {
    const d = deny()
    for (const tool of EDITORS) {
      for (const f of [
        '.zshrc',
        '.zprofile',
        '.zshenv',
        '.zlogin',
        '.bashrc',
        '.bash_profile',
        '.profile',
        '.npmrc',
        '.bunfig.toml',
        '.gitconfig',
      ])
        expect(d, `${tool} ${f}`).toContain(`${tool}(//home/alex/${f})`)
      for (const f of [
        '.config/fish',
        'Library/LaunchAgents',
        'Library/LaunchDaemons',
        '.ssh',
        '.config/git',
        '.local/bin',
      ]) {
        expect(d, `${tool} ${f}`).toContain(`${tool}(//home/alex/${f}/**)`)
        expect(d, `${tool} ${f} bare`).toContain(`${tool}(//home/alex/${f})`)
      }
      for (const f of ['/opt/homebrew/bin', '/usr/local/bin']) {
        expect(d, `${tool} ${f}`).toContain(`${tool}(/${f}/**)`)
        expect(d, `${tool} ${f} bare`).toContain(`${tool}(/${f})`)
      }
    }
    expect(d.some((r) => r.startsWith('Read(') && /\.zshrc|LaunchAgents|\/usr\/local\/bin/.test(r))).toBe(false)
  })
  test('PATH folders are added; tmp, lead-folder, glob, relative and too-broad ones are left out; no duplicates', () => {
    const d = deny({
      folder: '/home/alex/work/trip',
      tmpDirs: ['/home/alex/tmpd'],
      pathDirs: [
        '/home/alex/.cargo/bin',
        '/home/alex/.cargo/bin',
        '/usr/bin',
        '/home/alex/.local/bin', // already in the fixed list
        'relative/bin',
        '',
        '/tmp/x',
        '/private/tmp/y',
        '/var/folders/ab/cd/T',
        '/private/var/folders/ab',
        '/home/alex/tmpd/bin',
        '/home/alex/work/trip/bin',
        '/home/alex/work/trip',
        '/home/alex/work',
        '/',
        '/odd[1]/bin',
        '/odd*/bin',
      ],
    })
    for (const tool of EDITORS) {
      expect(d, tool).toContain(`${tool}(//home/alex/.cargo/bin/**)`)
      expect(d, tool).toContain(`${tool}(//home/alex/.cargo/bin)`)
      expect(d, tool).toContain(`${tool}(//usr/bin/**)`)
    }
    const text = d.join('\n')
    for (const left of ['relative', '(//tmp/', '/private/tmp', '/var/folders', 'tmpd', 'work/trip/bin', 'odd'])
      expect(text, left).not.toContain(left)
    expect(d).not.toContain('Edit(//home/alex/work/**)') // a folder around the lead's own would lock it out
    expect(d).not.toContain('Edit(///**)')
    expect(new Set(d).size).toBe(d.length)
  })
  test("Edit (so NotebookEdit and Write too) is denied on the roots and on the lead's own .claude and marker", () => {
    const d = deny({ folder: '/home/alex/work/trip' })
    for (const r of [
      'Edit(//home/alex/My-Agent/**)',
      'Edit(//home/alex/.claude/**)',
      'Edit(//home/alex/.claude.json)',
      'Edit(//home/alex/work/trip/.claude/**)',
      'Edit(//home/alex/work/trip/.talos-lead)',
    ])
      expect(d, r).toContain(r)
  })
})

describe('leadSettings: hooks', () => {
  test('no PreToolUse hook; the Stop hook and turn marker are registered once each', () => {
    const s = leadSettings(opts)
    expect(s.hooks).not.toHaveProperty('PreToolUse')
    expect(s.hooks.Stop).toHaveLength(1)
    expect(s.hooks.UserPromptSubmit).toHaveLength(1)
    expect(s.hooks.Stop[0]?.hooks[0]?.command).toContain('.claude/hooks/board-stop.sh')
    expect(s.hooks.UserPromptSubmit[0]?.hooks[0]?.command).toContain('.claude/hooks/turn-start.sh')
    expect(JSON.stringify(s)).not.toContain('lead-guard')
    expect(LEAD_BOARD_MAX).toBe(4096)
  })
})

describe('leadSettings: the OS sandbox', () => {
  test('Monitor, Tmux and PowerShell are denied outright, and so are the cross-session tools', () => {
    const d = deny()
    for (const t of ['Monitor', 'Tmux', 'PowerShell', 'SendMessage', 'ListAgents', 'RemoteTrigger'])
      expect(d, t).toContain(t)
    expect(([...LEAD_DENIED_TOOLS] as string[]).sort()).toEqual(
      ['ListAgents', 'Monitor', 'PowerShell', 'RemoteTrigger', 'SendMessage', 'Tmux'].sort(),
    )
  })
})

describe("mergeLeadSettings: a re-run keeps the owner's edits and never drops a fence rule", () => {
  test("the lead's own cache folders are put back; an owner env key stays", () => {
    const fresh = leadSettings({ ...opts, folder: '/home/alex/work/trip' })
    const m = mergeLeadSettings({ env: { FOO: '1', npm_config_cache: '/home/alex/.npm' } }, fresh)
    expect(m.env).toMatchObject({ FOO: '1', npm_config_cache: '/home/alex/work/trip/.cache/npm' })
  })

  test('the sandbox is rebuilt from the safe keys: only the owner network object survives, everything else is dropped', () => {
    const fresh = leadSettings(opts)
    const m = mergeLeadSettings(
      {
        sandbox: {
          enabled: false,
          excludedCommands: ['docker'],
          filesystem: { allowRead: ['/Users/alex'], allowWrite: ['/Users/alex'], disabled: true },
          autoAllowBashIfSandboxed: true,
          somethingNew: 1,
          network: { allowedDomains: ['example.com'] },
        },
      },
      fresh,
    ) as { sandbox: Record<string, unknown> }
    expect(m.sandbox).toEqual({
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      network: { allowedDomains: ['example.com'] },
    })
    const noNet = mergeLeadSettings({ sandbox: { network: 'x', excludedCommands: ['a'] } }, fresh) as {
      sandbox: Record<string, unknown>
    }
    expect(noNet.sandbox).toEqual({ ...fresh.sandbox })
  })
})
