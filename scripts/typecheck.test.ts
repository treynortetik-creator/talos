// gate-reads: package.json apps/*/package.json packages/*/package.json e2e/package.json
// scripts/typecheck.mjs: the one place that picks the compiler of every typecheck (the gate, CI, each package's `typecheck`).
// Default tsgo (the native compiler); TALOS_TYPECHECK=tsc is the fallback. tsc exits 2 on type errors and tsgo exits 1: both are a failure.
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const real = join(here, 'typecheck.mjs')
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/**
 * A scratch repo root: a copy of the script in scripts/ and fake `tsc` and `tsgo` in node_modules/.bin (the only place the script looks), each recording its
 * name and arguments and exiting with the code asked for. `bins: false` leaves node_modules/.bin empty.
 */
function bin(exits: { tsc?: number; tsgo?: number } = {}, bins = true) {
  const dir = mkdtempSync(join(tmpdir(), 'tc-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'scripts'))
  mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true })
  copyFileSync(real, join(dir, 'scripts', 'typecheck.mjs'))
  const log = join(dir, 'calls.log')
  for (const name of bins ? (['tsc', 'tsgo'] as const) : []) {
    const f = join(dir, 'node_modules', '.bin', name)
    writeFileSync(f, `#!/bin/sh\necho "${name} $*" >> "${log}"\nexit ${exits[name] ?? 0}\n`)
    chmodSync(f, 0o755)
  }
  return { dir, calls: () => (readFileSync(log, 'utf8') || '').trim().split('\n') }
}
function run(b: { dir: string }, env: Record<string, string | undefined>, args: string[] = [], path?: string) {
  const e: Record<string, string | undefined> = {
    PATH: [path, dirname(process.execPath), '/usr/bin', '/bin'].filter(Boolean).join(delimiter),
    ...env,
  }
  return spawnSync(process.execPath, [join(b.dir, 'scripts', 'typecheck.mjs'), ...args], {
    env: e as NodeJS.ProcessEnv,
    encoding: 'utf8',
  })
}

describe('typecheck.mjs', () => {
  it('an exit of 1 (tsgo) or 2 (tsc) with type errors is a failure, for either compiler', () => {
    for (const [which, code] of [
      ['tsgo', 1],
      ['tsc', 2],
      ['tsc', 1],
      ['tsgo', 2],
    ] as const) {
      const b = bin({ [which]: code })
      expect(run(b, { TALOS_TYPECHECK: which }).status, `${which} exit ${code}`).not.toBe(0)
    }
  })
})
