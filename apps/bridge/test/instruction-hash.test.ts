import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { agentInstructions, INSTRUCTIONS } from '../src/bridge.ts'
import * as moved from '../src/instructions.ts'

// SHA-256 of the text each kind of session receives, taken from the code before the instruction text moved to instructions.ts.
// A change to what the agent is told is deliberate: update the hash with it.
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const APPS = 'APPS TEXT'

describe('what the agent is told', () => {
  const cases: Array<[string, Parameters<typeof agentInstructions>[0], string]> = [
    ['main', { worker: false, trust: false }, '0cf03b5f35063f4f96337060d1ebc82c83c8c2abdae81e1c949a101d7bc83207'],
    [
      'main with apps',
      { worker: false, trust: false, appInstructions: APPS },
      '9d58eb7f8a84f5e8b425b25ae6c765dc0d435428373941bb49f7f10743edd4ef',
    ],
    [
      'main with trust',
      { worker: false, trust: true },
      'ea36d2c002c5430382d613ee778c1133a7a64d47722c58a368513957082d8b04',
    ],
    [
      'main with trust and apps',
      { worker: false, trust: true, appInstructions: APPS },
      'bc13e1fbac2379d293aee73caebff9c35ea5658349d1d7c274a148ec0703f814',
    ],
    [
      'main with the self-map',
      {
        worker: false,
        trust: false,
        self: { bridgeDir: '/home/alex/talos-app', commit: 'abc1234', relayVersion: '9f8e7d6' },
      },
      'e71d8995970e2a957dbb9b66a1022d5efc795306480222632045f1f66f46f546',
    ],
    ['worker', { worker: true, trust: false }, '350d5b12ffc71ee68cf2afd813eda08b0c22b8a949999b1da888c1fadded3983'],
    [
      'worker, trust and apps (neither reaches it)',
      { worker: true, trust: true, appInstructions: APPS },
      '350d5b12ffc71ee68cf2afd813eda08b0c22b8a949999b1da888c1fadded3983',
    ],
  ]
  for (const [name, opts, hash] of cases)
    test(`the ${name} text is unchanged`, () => {
      expect(sha(agentInstructions(opts))).toBe(hash)
    })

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

  test('a relative or missing TALOS_AGENT_DIR leaves the worker text as it was; the server passes its own environment', () => {
    const plain = agentInstructions({ worker: true, trust: false })
    expect(agentInstructions({ worker: true, trust: false, env: { TALOS_AGENT_DIR: 'agent' } })).toBe(plain)
    expect(agentInstructions({ worker: true, trust: false, env: {} })).toBe(plain)
    // the wiring: server.ts hands agentInstructions process.env (read as text: the server starts a whole bridge)
    expect(readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8')).toMatch(
      /instructions: agentInstructions\(\{[^}]*env: process\.env/s,
    )
  })

  test('bridge.ts exports the same text instructions.ts holds', () => {
    expect(INSTRUCTIONS).toBe(moved.INSTRUCTIONS)
    expect(INSTRUCTIONS.length).toBeGreaterThan(0)
  })
})
