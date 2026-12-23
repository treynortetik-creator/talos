// The three recorded fixtures (scripts/record-sdk-fixture.ts, real Sonnet runs, scrubbed): each replays as the stream the runner
// will see, folds through the text coalescer to the reply, and stays clean under the scrub's own leak check.
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { newScrubState, scrubSdkRecording } from '../../src/sdk-thread/fixture-scrub.ts'
import { FIXTURE_DIR } from './fixture-replay.ts'

describe('recorded fixtures', () => {
  it.each(['simple', 'tool-ask', 'crash'])(
    '%s is already clean: the scrub finds no leak and changes nothing',
    (name) => {
      const lines = readFileSync(join(FIXTURE_DIR, `${name}.jsonl`), 'utf8')
        .trim()
        .split('\n')
      const recorded = lines.map((l) => JSON.parse(l))
      // A committed recording is independent of the account running the replay.
      const state = newScrubState({ home: '/home/fixture-owner', user: 'fixture-owner' })
      const again = scrubSdkRecording(recorded, state)
      expect(again.leaks).toEqual([])
      expect(again.messages).toEqual(recorded)
    },
  )
})
