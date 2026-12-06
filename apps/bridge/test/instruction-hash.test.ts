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
    ['main', { worker: false, trust: false }, '610c864e87335b122bdd1eb4c45e7c17121270d3b0610b80d063ee6c71636a58'],
    [
      'main with apps',
      { worker: false, trust: false, appInstructions: APPS },
      'f7d0052f152206ea314189ff4e25d2e92c61a3bbf3bf4053b3bc6a6813cd5b04',
    ],
    [
      'main with trust',
      { worker: false, trust: true },
      'd798e1295749077c5d1120a7d2acbc1f02969f1a1a78b253efdd92aae4d26232',
    ],
    [
      'main with trust and apps',
      { worker: false, trust: true, appInstructions: APPS },
      '37a81228c1c0faca370000533bd20e01f30c2d339f11f39b1ee4959fe5a81f2d',
    ],
    [
      'main with the self-map',
      {
        worker: false,
        trust: false,
        self: { bridgeDir: '/home/alex/talos-app', commit: 'abc1234', relayVersion: '9f8e7d6' },
      },
      '07dce33e5ebe06efe4bf6cec07f471d8113a3892f5e9b6a43862f22e628f2fe2',
    ],
    ['worker', { worker: true, trust: false }, '1de576312d0955836de48591bed212f33a759fa693d167525eb16b8b11cfec10'],
    [
      'worker, trust and apps (neither reaches it)',
      { worker: true, trust: true, appInstructions: APPS },
      '1de576312d0955836de48591bed212f33a759fa693d167525eb16b8b11cfec10',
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
