// Claude Code matches a file path in a permission rule with Read( ) for every file-reading tool and Edit( ) for every
// file-writing one, and nothing else: in 2.1.39 the file tools ask only for "Read" and "Edit" rules (its "read" and "edit"
// kinds), and 2.1.322 says so at every start: Write( ) and NotebookEdit( ) "never matches, use Edit( )", Glob( ) "use Read( )",
// Grep( ) never matches, MultiEdit "matches no known tool". The thread-session and lead settings carried those dead rows, ~820
// warning lines a start on one Mac (2026-11-19). They now carry Read( ) and Edit( ) path rules only, on the same paths.

import { describe, expect, test } from 'bun:test'
import { allPathRules } from './path-rules-inputs.ts'

describe('the rules now: Read( ) and Edit( ) path rules only', () => {
  const now = allPathRules()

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
})
