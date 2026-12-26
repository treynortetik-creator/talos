// gate-reads: package.json apps/*/package.json packages/*/package.json e2e/package.json
// scripts/typecheck.mjs: the one place that picks the compiler of every typecheck (the gate, CI, each package's `typecheck`).
// Default tsgo (the native compiler); TALOS_TYPECHECK=tsc is the fallback. tsc exits 2 on type errors and tsgo exits 1: both are a failure.
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, it } from 'vitest'
import { ROOT } from './size-report.ts'

const dir = mkdtempSync(join(tmpdir(), 'tc-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

it('an exit of 1 (tsgo) or 2 (tsc) with type errors is a failure, for either compiler', () => {
  // a scratch repo root with a copy of the script and compilers that only exit, in the one place the script looks
  const script = join(dir, 'scripts', 'typecheck.mjs')
  const bin = join(dir, 'node_modules', '.bin')
  mkdirSync(join(dir, 'scripts'))
  mkdirSync(bin, { recursive: true })
  copyFileSync(join(ROOT, 'scripts/typecheck.mjs'), script)
  const status = (which: string, code: number) => {
    for (const name of ['tsc', 'tsgo'])
      writeFileSync(join(bin, name), `#!/bin/sh\nexit ${name === which ? code : 0}\n`, { mode: 0o755 })
    return spawnSync(process.execPath, [script], { env: { ...process.env, TALOS_TYPECHECK: which } }).status
  }
  for (const which of ['tsgo', 'tsc']) {
    expect(status(which, 0), which).toBe(0)
    for (const code of [1, 2]) expect(status(which, code), `${which} exit ${code}`).not.toBe(0)
  }
})
