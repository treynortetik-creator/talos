// mem_index only honours a leftover lock whose pid is still a mem_index process (a reused pid is someone else's)
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { expect, test } from 'vitest'

test('the indexer respects a live writer and takes over a reused pid', () => {
  // This Python process has mem_index on its command line. Its parent is the unrelated Vitest worker.
  const probe = `
import os, tempfile
from pathlib import Path
import mem_index as index

with tempfile.TemporaryDirectory() as tmp:
    lock = Path(tmp) / "lock"
    index.M.INDEX_DIR = tmp
    index.M.LOCK_DIR = str(lock)
    index.M.LOG_PATH = str(Path(tmp) / "index.log")
    lock.mkdir()
    pid = lock / "pid"
    pid.write_text(str(os.getpid()))
    # Stop at the point where indexing would start. No model or database needed.
    index.run = lambda start: 42
    print(index.main(), pid.read_text() == str(os.getpid()))
    pid.write_text(str(os.getppid()))
    print(index.main(), lock.exists())
`
  const r = spawnSync('python3', ['-B', '-c', probe], {
    cwd: join(import.meta.dirname, '../kit/scripts/memory'),
    encoding: 'utf8',
  })
  expect(r.status, r.stderr).toBe(0)
  expect(r.stdout.trim().split('\n').slice(-2)).toEqual(['0 True', '42 False'])
})
