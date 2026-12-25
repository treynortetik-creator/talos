// Claude Code matches a file path in a permission rule with Read( ) for every file-reading tool and Edit( ) for every
// file-writing one, and nothing else: in 2.1.39 the file tools ask only for "Read" and "Edit" rules (its "read" and "edit"
// kinds), and 2.1.322 says so at every start: Write( ) and NotebookEdit( ) "never matches, use Edit( )", Glob( ) "use Read( )",
// Grep( ) never matches, MultiEdit "matches no known tool". The thread-session and lead settings carried those dead rows, ~820
// warning lines a start on one Mac (2026-11-19). They now carry Read( ) and Edit( ) path rules only, on the same paths.

import { describe, expect, test } from 'bun:test'
import { HOOK_MATCHER } from '../src/guards/install.ts'
import { allPathRules } from './path-rules-inputs.ts'

const READS = new Set(['Read', 'Grep', 'Glob'])
const WRITES = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit'])
/** `Tool(/abs...)` (a file path rule) as [tool, path]; anything else (Bash, MCP, a bare tool name) is not one. */
const pathRule = (r: string): [string, string] | undefined => {
  const m = /^([A-Za-z]+)\((\/.*)\)$/.exec(r)
  return m && (READS.has(m[1] as string) || WRITES.has(m[1] as string)) ? [m[1] as string, m[2] as string] : undefined
}

describe('the rules now: Read( ) and Edit( ) path rules only', () => {
  const now = allPathRules()

  test('no Grep, Glob, Write, NotebookEdit or MultiEdit path rule is left', () => {
    for (const [name, rules] of Object.entries(now)) {
      const dead = rules.filter((r) => {
        const p = pathRule(r)
        return p && p[0] !== 'Read' && p[0] !== 'Edit'
      })
      expect(dead, name).toEqual([])
    }
  })

  test('what each list keeps a session out of is still named', () => {
    const [home, agent, user] = ['//Users/alex/.config/Talos/App', '//Users/alex/Talos-Agent', '//Users/alex']
    const kept: Record<string, string[]> = {
      fenceDenyRules: [`Read(${home}/**)`, `Edit(${home}/**)`],
      workerFilesDenyRules: [`Edit(${home}/workers/**)`],
      settingsFileRulesDeny: [`Edit(${agent}/.claude/**)`, `Edit(${agent}/.mcp.json)`, `Edit(${agent}/.env*)`],
      settingsFileRulesFenceOffDeny: [`Edit(${user}/.claude/settings.json)`],
      settingsFileRulesFenceOffAsk: [`Edit(${user}/.claude/agents/**)`],
      agentScriptDenyRules: [`Edit(${agent}/hooks/**)`, `Edit(${agent}/kit/hooks/**)`],
      stateFileDenyRules: [`Edit(${agent}/threads/research.state.md/*)`],
      leadSettingsLight: [
        `Read(${agent}/**)`,
        `Edit(${agent}/**)`,
        `Read(${user}/.claude/**)`,
        `Edit(${user}/.claude/**)`,
      ],
      leadSettingsSandbox: [`Read(${agent}/**)`, `Edit(${agent}/**)`],
    }
    for (const [name, rules] of Object.entries(kept)) expect(now[name], name).toEqual(expect.arrayContaining(rules))
  })

  test('the guard hook still runs on every tool that writes a file, and on Read and Grep for the saved keys only (keys-guard.ts)', () => {
    expect(HOOK_MATCHER.split('|').sort()).toEqual([
      'Bash',
      'Edit',
      'Grep',
      'MultiEdit',
      'NotebookEdit',
      'Read',
      'Write',
    ])
  })
})
