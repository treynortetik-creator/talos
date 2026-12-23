// HB L7: reading a source's start time with `ps` must not stop the bridge's event loop. A fake `ps` that takes a while stands in
// for a slow machine; the real `ps` is used for the answer shapes.
import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { runSource } from '../../src/heartbeat/spawn.ts'

const realPath = process.env.PATH
const dirs: string[] = []
afterEach(() => {
  process.env.PATH = realPath
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** Puts a `ps` first on PATH that runs `body` (sh). */
function fakePs(body: string) {
  const d = mkdtempSync(join(tmpdir(), 'ps-'))
  dirs.push(d)
  mkdirSync(join(d, 'bin'))
  writeFileSync(join(d, 'bin', 'ps'), `#!/bin/sh\n${body}\n`)
  chmodSync(join(d, 'bin', 'ps'), 0o755)
  process.env.PATH = `${join(d, 'bin')}:${realPath}`
}

/** How many times a 20 ms timer fired while `work` ran. */
async function ticksDuring(work: Promise<unknown>): Promise<number> {
  let n = 0
  const t = setInterval(() => n++, 20)
  try {
    await work
  } finally {
    clearInterval(t)
  }
  return n
}

describe('processInfo', () => {
  test('starting a source with a slow ps does not stall the loop, and the source still gets its input', async () => {
    fakePs('sleep 0.6; /bin/ps "$@"')
    let started = 0
    const run = runSource({
      argv: ['/bin/cat'],
      env: { PATH: '/bin:/usr/bin' },
      stdin: 'hello',
      timeoutMs: 10_000,
      onStart: () => started++,
    })
    const ticks = await ticksDuring(run)
    const r = await run
    expect(r.ok && r.stdout).toBe('hello')
    expect(started).toBe(1)
    expect(ticks).toBeGreaterThanOrEqual(10)
  })
})
