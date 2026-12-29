// Terminal on demand (SDK W4, ticket 188): "Open terminal" sets an SDK thread's runtime to `cli` (the existing switch ends the SDK child at
// idle and the pane resumes the same conversation); closing the terminal, or TERMINAL_RETURN_MS without any, sets it back. The controller
// owns no second switch: it only writes the runtime field and keeps its own small file so a restart cannot lose the deadline.
import { expect, it } from 'bun:test'
import { realpathSync } from 'node:fs'
import { fakeClock } from '@talos-app/testkit'
import { TerminalFlip } from '../../src/sdk-thread/terminal-flip.ts'
import { testTempDir } from '../temp-dirs.ts'

it('opening the terminal yields to the pane and closing the last view returns to the SDK', () => {
  const home = realpathSync(testTempDir('flip-'))
  let runtime: 'sdk' | 'cli' = 'sdk'
  const f = new TerminalFlip({
    home,
    clock: fakeClock(),
    runtime: () => runtime,
    setRuntime: (_, to) => {
      runtime = to
      return true
    },
    startPane: () => {},
    audit: () => {},
  })
  expect(f.open('trip')).toBe('flipped')
  expect(String(runtime)).toBe('cli')
  f.released('trip')
  expect(runtime).toBe('sdk')
})
