import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { agentInstructions, INSTRUCTIONS } from '../src/bridge.ts'
import * as moved from '../src/instructions.ts'

// SHA-256 of the text each kind of session receives, taken from the code before the instruction text moved to instructions.ts.
// A change to what the agent is told is deliberate: update the hash with it.
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const APPS = 'APPS TEXT'

describe('what the agent is told', () => {
  const cases: Array<[string, Parameters<typeof agentInstructions>[0], string]> = [
    ['main', { worker: false, trust: false }, 'a69dc8b1d4df3a05c40403efe3ced0520284fade19987da92cbe4c96a3e1fb8a'],
    [
      'main with apps',
      { worker: false, trust: false, appInstructions: APPS },
      '3f26c64f7776a51f2ee82288a7d44714d909b848bc990eb0a909d1b780a96898',
    ],
    [
      'main with trust',
      { worker: false, trust: true },
      '926a9a028fe33631bf0adbe82eb25078eff0a7103354f5d78c93bde2b2d1c88c',
    ],
    [
      'main with trust and apps',
      { worker: false, trust: true, appInstructions: APPS },
      '87de9217170c588d599a6d3280542c20a6949ed16480882800f91b5c9409e8ee',
    ],
    [
      'main with the self-map',
      {
        worker: false,
        trust: false,
        self: { bridgeDir: '/home/alex/talos-app', commit: 'abc1234', relayVersion: '9f8e7d6' },
      },
      'ab54a57f959d5af63d40582cd502ca1f92730633bf7abec45e5c494ee9ef0adf',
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

  test('bridge.ts exports the same text instructions.ts holds', () => {
    expect(INSTRUCTIONS).toBe(moved.INSTRUCTIONS)
    expect(INSTRUCTIONS.length).toBeGreaterThan(0)
  })
})
