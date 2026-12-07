// quietWatchFile looks at the file itself on a timer, so an edit is never lost to the OS folder watch (which misses a
// rewrite in place and is late under load on macOS). These tests use a short interval and real files.
import { afterEach, expect, test } from 'bun:test'
import { renameSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { quietWatchFile } from '../src/fs-watch.ts'
import { tempHome, waitFor } from './helpers.ts'

const open: Array<{ close(): void }> = []
afterEach(() => {
  for (const w of open.splice(0)) w.close()
})
function watched(path: string) {
  const state = { n: 0 }
  open.push(quietWatchFile(path, () => state.n++, 50))
  return state
}

test(
  'a file rewritten in place is reported',
  async () => {
    const p = join(tempHome(), 'config.json')
    writeFileSync(p, '{"a":1}')
    const s = watched(p)
    writeFileSync(p, '{"a":22}')
    await waitFor(() => s.n > 0, 3000, 'the in-place edit')
  },
  t(30_000),
)

test(
  'a file replaced by a rename, with the same size and times, is reported (only the inode differs)',
  async () => {
    const dir = tempHome()
    const p = join(dir, 'config.json')
    writeFileSync(p, '{"a":1}')
    const next = join(dir, 'next.tmp')
    writeFileSync(next, '{"a":1}')
    // the same fixed times on both: a changed inode is the only difference
    for (const f of [p, next]) utimesSync(f, 1_700_000_000, 1_700_000_000)
    expect(statSync(next).mtimeMs).toBe(statSync(p).mtimeMs)
    const s = watched(p)
    renameSync(next, p)
    await waitFor(() => s.n > 0, 3000, 'the replaced file')
  },
  t(30_000),
)

test('after close, an edit is not reported', async () => {
  const p = join(tempHome(), 'config.json')
  writeFileSync(p, '{"a":1}')
  const state = { n: 0 }
  const w = quietWatchFile(p, () => state.n++, 50)
  w.close()
  writeFileSync(p, '{"a":22}')
  await Bun.sleep(400) // timing-ok: a negative window, several 50 ms intervals pass with the watch closed
  expect(state.n).toBe(0)
})

test(
  'an edit made right after the watch starts is reported, for every one of 400 files',
  async () => {
    const dir = tempHome()
    const seen: number[] = []
    for (let i = 0; i < 400; i++) {
      const p = join(dir, `c${i}.json`)
      writeFileSync(p, '{}')
      seen.push(0)
      open.push(quietWatchFile(p, () => seen[i]++, 20))
      writeFileSync(p, `{"a":${i}}`) // at once: the first look of the watch must not take this edit as its starting point
    }
    await waitFor(() => seen.every((n) => n > 0), 5000, 'every immediate edit')
  },
  t(30_000),
)
