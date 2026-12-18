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
    ['main', { worker: false, trust: false }, 'be9a3f44a9b594ac98ad5e461c7768890407a1b1664c5d52bc2826c64408fda6'],
    [
      'main with apps',
      { worker: false, trust: false, appInstructions: APPS },
      'fef7773681d273a533d3fb14dd9c4a0a81c0b849773fb44c437c153d7e0ea651',
    ],
    [
      'main with trust',
      { worker: false, trust: true },
      '4a7d4796a89bb7948080c5f35aab44b7a2cc1104028ccef4b26d1f72811e10b5',
    ],
    [
      'main with trust and apps',
      { worker: false, trust: true, appInstructions: APPS },
      'f2d0b4ff0b2c74938e65db5f8367be6883eccd77589ad30b86854667f37ec94f',
    ],
    [
      'main with the self-map',
      {
        worker: false,
        trust: false,
        self: { bridgeDir: '/home/alex/talos-app', commit: 'abc1234', relayVersion: '9f8e7d6' },
      },
      '02ba09c5de30b6b3d60a7fab9a804f7793b2061f55f3ac2e9c53d6b2c2780308',
    ],
    ['worker', { worker: true, trust: false }, '1817fd44228569acc1db0d0690464a45a740a04918c89c6807c7302f38d414c8'],
    [
      'worker, trust and apps (neither reaches it)',
      { worker: true, trust: true, appInstructions: APPS },
      '1817fd44228569acc1db0d0690464a45a740a04918c89c6807c7302f38d414c8',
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
