// The lead's protected roots: what the OS sandbox and the deny rules are told to keep a lead out of. All names are
// fictional; no real ~/.claude is read.
import { describe, expect, test } from 'bun:test'
import { defaultLeadRoots } from '../src/lead/fence.ts'

const home = '/Users/alex'
const agent = '/Users/alex/work/my-agent'
const talos = '/Users/alex/.talos-app'
const base = { agentDir: agent, talosHome: talos, home }

describe('defaultLeadRoots', () => {
  test("Claude Code's global config file and its backup are always roots", () => {
    for (const claudeDir of ['/Users/alex/.claude', '/Volumes/x/claude-cfg']) {
      const roots = defaultLeadRoots({ ...base, claudeDir })
      expect(roots).toContain('/Users/alex/.claude.json')
      expect(roots).toContain('/Users/alex/.claude.json.backup')
      expect(roots).toContain('/Users/alex/.claude')
      expect(roots).toContain(claudeDir)
    }
  })
})
