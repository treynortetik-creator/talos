// What the Chronos adapter's child process sees: a stand-in `chronos` writes its environment out. Also runnable as a script, so a test
// can give this process a TZ for real without changing its own time zone (a bun test file cannot put that back).
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeProgram } from '../../../../packages/testkit/src/fake-program.ts'
import { ChronosAdapter } from '../../src/schedules/chronos-adapter.ts'

/** The environment the adapter's child saw: a stand-in `chronos` that writes `env` out and prints a harmless answer. */
export async function childEnv(inherit?: Record<string, string>): Promise<Record<string, string>> {
  const dir = mkdtempSync(join(tmpdir(), 'talos-adapter-identity-'))
  const out = join(dir, 'env.txt')
  const bin = join(dir, 'chronos')
  fakeProgram(bin, `#!/bin/sh\n/usr/bin/env > '${out}'\necho '{}'\n`)
  const adapter = new ChronosAdapter({
    bin,
    timeoutMs: 20_000,
    env: { path: '/usr/bin:/bin', home: '/nohome/alex' },
    inherit,
  })
  try {
    await adapter.raw(['start', 'job'], undefined, 20_000, true).catch(() => {})
  } finally {
    adapter.close()
  }
  const e: Record<string, string> = {}
  for (const line of readFileSync(out, 'utf8').split('\n')) {
    const i = line.indexOf('=')
    if (i > 0) e[line.slice(0, i)] = line.slice(i + 1)
  }
  return e
}

if (import.meta.main) {
  const inherit = process.env.ADAPTER_INHERIT_JSON
  console.log(JSON.stringify(await childEnv(inherit === undefined ? undefined : JSON.parse(inherit))))
}
