// Claude Code matches file paths with Read( ) for every file-reading tool and Edit( ) for every file-writing one, nothing else (2.1.322:
// Write( ), NotebookEdit( ), Glob( ), Grep( ) and MultiEdit rules never match). The thread-session and lead settings carried those dead
// rows (~820 warning lines a start, 2026-11-19); they now carry Read( ) and Edit( ) path rules only, on the same paths.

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
