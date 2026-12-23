import { describe, expect, test } from 'bun:test'
import { agentInstructions } from '../src/bridge.ts'

describe('what the agent is told', () => {
  test('a worker that knows the agent folder is told the shared memory, in words, with the absolute path', () => {
    const text = agentInstructions({ worker: true, trust: false, env: { TALOS_AGENT_DIR: '/home/alex/agent' } })
    expect(text.startsWith(agentInstructions({ worker: true, trust: false }))).toBe(true)
    const memory = text.slice(agentInstructions({ worker: true, trust: false }).length)
    expect(memory).toContain('/home/alex/agent')
    expect(memory).toContain('wiki/, memory/ and .learnings/ are the one memory shared')
    expect(memory).toContain('/home/alex/agent/scripts/recall.py')
    expect(memory).toContain('Edit only (no shell writes)')
    expect(memory).toContain('/home/alex/agent/CLAUDE.md')
    expect(memory).toContain('/home/alex/agent/.claude/rules/')
    expect(memory).toContain('memory/STATE.md')
    expect(memory).toContain('memory/personal/')
    // Main never gets it
    expect(
      agentInstructions({ worker: false, trust: false, env: { TALOS_AGENT_DIR: '/home/alex/agent' } }),
    ).not.toContain('recall.py')
  })

  for (const worker of [false, true]) {
    test(`the ${worker ? 'worker' : 'main'} session can save and refresh research at the configured Nyx address`, () => {
      const opts = { worker, trust: false }
      expect(agentInstructions(opts)).not.toContain('nyx_remember')
      const words = agentInstructions({ ...opts, nyxUrl: 'https://example.com/nyx/' })
      expect(words).toContain('https://example.com/nyx/page/<returned id>')
      expect(words).toContain('nyx_remember (action: create')
      expect(words).toContain('action: update, the same id, the opened version')
    })
  }
})
