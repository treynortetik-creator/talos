// Chronos answers in UTF-8, and the pipe hands its answer over in pieces cut at any byte: a letter that takes two to four bytes
// can arrive in two pieces. It must still be the letter the owner wrote. Real Chronos behind a pipe that hands over 1021 bytes
// at a time, so the cuts do not depend on this computer's pipe size.
import { afterEach, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { ChronosAdapter } from '../../../src/schedules/chronos-adapter.ts'
import { ChronosBox, draft, longTimeouts, MON_0700_EDT, REPO } from '../harness.ts'

longTimeouts()

let box: ChronosBox
afterEach(() => box?.dispose())

function adapterInPieces() {
  box = new ChronosBox(MON_0700_EDT, undefined, join(REPO, 'apps', 'chronos'))
  box.configure({ sessionRunner: 'talos', approvalRequired: true })
  const bin = join(box.dir, 'chronos-in-pieces')
  writeFileSync(
    bin,
    `#!/usr/bin/env python3
import os, subprocess, sys, time
out = subprocess.run([${JSON.stringify(box.bin)}] + sys.argv[1:], stdin=sys.stdin.buffer, stdout=subprocess.PIPE)
for i in range(0, len(out.stdout), 1021):
    os.write(1, out.stdout[i:i + 1021])
    time.sleep(0.003)
sys.exit(out.returncode)
`,
    { mode: 0o700 },
  )
  return new ChronosAdapter({
    bin,
    testRoot: box.dir,
    config: box.configFile,
    timeoutMs: t(30_000),
    chronosNow: () => MON_0700_EDT,
    env: { path: process.env.PATH ?? '/usr/bin:/bin', home: box.home },
    ownerHost: 'mac',
  })
}

const PROMPT = `Résumé für heute — “alles” 日本語 🗓️\n`.repeat(200)

test('a long prompt with accents reaches the session and the edit form as it was written', async () => {
  const a = adapterInPieces()
  box.create(draft({ prompt: PROMPT }))
  const run = await a.sessionPrompt('daily-digest')
  expect(run.ok && run.prompt.includes('\uFFFD')).toBe(false)
  expect(run.ok && run.prompt).toBe(PROMPT)
  expect((await a.detail('daily-digest', null))?.detail.prompt).toBe(PROMPT)
})
