// gate-reads: apps/bridge/src/*
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Bun's import.meta.path and import.meta.dir are undefined under Node, and the contract suite (Vitest) imports bridge
// files. Bridge source resolves its own location from import.meta.url instead.
const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src')
const BUN_ONLY = /import\.meta\.(path|dir)\b/

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...sourceFiles(p))
    else if (e.name.endsWith('.ts') && !e.name.endsWith('.test.ts')) out.push(p)
  }
  return out
}

describe('bridge source avoids Bun-only import.meta', () => {
  test('no non-test file under apps/bridge/src uses import.meta.path or import.meta.dir', () => {
    const files = sourceFiles(SRC)
    expect(files.length).toBeGreaterThan(50)
    const isCode = (l: string) => !/^\s*(\/\*|\*|\/\/)/.test(l)
    const bad = files.filter((f) =>
      readFileSync(f, 'utf8')
        .split('\n')
        .some((l) => isCode(l) && BUN_ONLY.test(l)),
    )
    expect(bad.map((f) => f.slice(SRC.length + 1))).toEqual([])
  })
})
