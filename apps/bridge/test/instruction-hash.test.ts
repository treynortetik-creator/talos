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
    ['main', { worker: false, trust: false }, 'e4cacf4768bb6fdfe97b0d31a7fb56c37dd3c43ca846b0e6e2b8f5f0560ea165'],
    [
      'main with apps',
      { worker: false, trust: false, appInstructions: APPS },
      'a6d0fc7e10eeef66edf24969b349b7d593e1ba1aa26d54e5f33f17e5a3aad338',
    ],
    [
      'main with trust',
      { worker: false, trust: true },
      'd2c237c53d64445800bb4e71d30f6e013c57eb1c5b3ba56fc4c4fdf2a282add8',
    ],
    [
      'main with trust and apps',
      { worker: false, trust: true, appInstructions: APPS },
      '175bd7ad7f47c7f26958b96c40f924723b50b4e43c1db67b5558426aec25c415',
    ],
    [
      'main with the self-map',
      {
        worker: false,
        trust: false,
        self: { bridgeDir: '/home/alex/talos-app', commit: 'abc1234', relayVersion: '9f8e7d6' },
      },
      'e7cce5a2373934a2b644b3e47f32a41cbed9dd4acab135fcb5562f52a4f3d978',
    ],
    ['worker', { worker: true, trust: false }, '27838b8db6586d8acd04647880cb272104451c1078a56a50340a4b1a644dec6a'],
    [
      'worker, trust and apps (neither reaches it)',
      { worker: true, trust: true, appInstructions: APPS },
      '27838b8db6586d8acd04647880cb272104451c1078a56a50340a4b1a644dec6a',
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

  test('bridge.ts exports the same text instructions.ts holds', () => {
    expect(INSTRUCTIONS).toBe(moved.INSTRUCTIONS)
    expect(INSTRUCTIONS.length).toBeGreaterThan(0)
  })
})
