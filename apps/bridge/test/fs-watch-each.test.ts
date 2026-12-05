// quietWatchEach: a folder that cannot be watched is left out, and the others are still watched (the bridge's home and sign-in folders).
import { expect, setDefaultTimeout, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { quietWatchEach } from '../src/fs-watch.ts'
import { eventually } from './helpers.ts'

setDefaultTimeout(t(30_000))

test('a missing folder is skipped; the folder after it is still watched and named in the callback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'watch-each-'))
  const seen: string[] = []
  const ws = quietWatchEach([join(dir, 'missing'), dir], (p) => seen.push(p))
  try {
    expect(ws).toHaveLength(1)
    // macOS arms a watch a moment after it returns, and drops changes made before: write again until one is seen
    let n = 0
    await eventually(() => {
      writeFileSync(join(dir, `f${n++}`), 'x')
      expect(seen).toContain(dir)
    })
    expect(seen).not.toContain(join(dir, 'missing'))
  } finally {
    for (const w of ws) w.close()
  }
})
