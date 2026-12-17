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
    ['main', { worker: false, trust: false }, 'eb3eefcbb2dbd97d6ec45323202503efd4f8c82a703d34afdb01ebbef6ecaa99'],
    [
      'main with apps',
      { worker: false, trust: false, appInstructions: APPS },
      '249f131d7499ba7d8dd1f97684b65a6511d0b1209a38127923cc80dbfefdafd4',
    ],
    [
      'main with trust',
      { worker: false, trust: true },
      '46eb7a3d53579bed7f7f9873e32e3502df581dd2b9d374e828a2199520f3cef5',
    ],
    [
      'main with trust and apps',
      { worker: false, trust: true, appInstructions: APPS },
      'ede8a94fdb69137a03404aa290a009d5412c70d86a0bf0edf08692fdffba4cee',
    ],
    [
      'main with the self-map',
      {
        worker: false,
        trust: false,
        self: { bridgeDir: '/home/alex/talos-app', commit: 'abc1234', relayVersion: '9f8e7d6' },
      },
      '6b318ac1d088cae39a2bba13e930b4aac8afecbee198522e54c11e985df20b1a',
    ],
    ['worker', { worker: true, trust: false }, '1eca25e4708f6a09f828f5544efdd91effffaaa9ca7e4fb9f6d8f5fb168c2e28'],
    [
      'worker, trust and apps (neither reaches it)',
      { worker: true, trust: true, appInstructions: APPS },
      '1eca25e4708f6a09f828f5544efdd91effffaaa9ca7e4fb9f6d8f5fb168c2e28',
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
