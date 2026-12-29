// The lead's settings.json: the OS sandbox switched on and locked, whole-root deny rules (the sandbox turns them into
// kernel-enforced read and write limits), connectors off including the owner's own MCP servers, and the two hooks.
// Fictional paths only.
import { describe, expect, test } from 'bun:test'
import { leadSettings, mergeLeadSettings } from '../src/lead/settings.ts'

const opts = {
  profile: 'sandbox' as const,
  agentDir: '/home/alex/My-Agent',
  talosHome: '/home/alex/.talos-app',
  home: '/home/alex',
  claudeDir: '/home/alex/.claude',
}
const deny = (extra = {}) => leadSettings({ ...opts, ...extra }).permissions.deny

describe('leadSettings: deny rules for whole roots', () => {
  test('the lower-case spelling is denied too, where it differs (a Mac disk takes either)', () => {
    expect(deny()).toContain('Read(//home/alex/my-agent/**)')
  })
})

test('lead files cannot alter startup scripts or programs on PATH', () => {
  const d = deny({ folder: '/home/alex/work/trip', pathDirs: ['/home/alex/tools', '/home/alex/work'] })
  expect(d).toContain('Edit(//home/alex/.zshrc)')
  expect(d).toContain('Edit(//home/alex/tools/**)')
  expect(d).not.toContain('Edit(//home/alex/work/**)')
})

describe('leadSettings: the OS sandbox', () => {
  test('Monitor, Tmux and PowerShell are denied outright, and so are the cross-session tools', () => {
    const d = deny()
    for (const t of ['Monitor', 'Tmux', 'PowerShell', 'SendMessage', 'ListAgents', 'RemoteTrigger'])
      expect(d, t).toContain(t)
  })
})

describe("mergeLeadSettings: a re-run keeps the owner's edits and never drops a fence rule", () => {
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
