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
    ['main', { worker: false, trust: false }, '9cb987ff3283f30aeb6218623f0217f37df3a9e6d0cfc13489fef4daab037307'],
    [
      'main with apps',
      { worker: false, trust: false, appInstructions: APPS },
      'dfa465a18e798aa56e1b5e0cbd297310f56fc630bde593135fb053cd4e9a34dd',
    ],
    [
      'main with trust',
      { worker: false, trust: true },
      '242824bb08fdc38bc246eaccf63d8800bbc2bf6aff1d0f2989e371b7e29949ed',
    ],
    [
      'main with trust and apps',
      { worker: false, trust: true, appInstructions: APPS },
      '12ea1cd0d7dcaf21ca05667503988a255763debd7c66f8ab938710414b9d954f',
    ],
    [
      'main with the self-map',
      {
        worker: false,
        trust: false,
        self: { bridgeDir: '/home/alex/talos-app', commit: 'abc1234', relayVersion: '9f8e7d6' },
      },
      '0d4e030574d9ff86db92473c467dfcbbb9de98d177ea93c8a1fe1d942affb07e',
    ],
    ['worker', { worker: true, trust: false }, 'c8b4e7c00c70964e767dfcf135be6dd00f8d930c24fe808cbf7f2aef53eb903b'],
    [
      'worker, trust and apps (neither reaches it)',
      { worker: true, trust: true, appInstructions: APPS },
      'c8b4e7c00c70964e767dfcf135be6dd00f8d930c24fe808cbf7f2aef53eb903b',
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
