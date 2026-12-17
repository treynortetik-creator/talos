// mem_index only honours a leftover lock whose pid is still a mem_index process (a reused pid is someone else's)
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, test } from 'vitest'

const KIT = resolve(import.meta.dirname, '../kit')

test('mem_index takes over a lock whose pid now belongs to an unrelated process', () => {
  const agent = mkdtempSync(join(tmpdir(), 'mi-'))
  cpSync(join(KIT, 'scripts'), join(agent, 'scripts'), { recursive: true })
  mkdirSync(join(agent, 'wiki'), { recursive: true })
  writeFileSync(join(agent, 'wiki/a.md'), '# A\nhello world\n')
  const lock = join(agent, '.index/.mem_index.lock.d')
  mkdirSync(lock, { recursive: true })
  const other = spawn('sleep', ['30'])
  try {
    writeFileSync(join(lock, 'pid'), String(other.pid))
    const old = new Date(Date.now() - 3600_000)
    utimesSync(lock, old, old)
    const r = spawnSync('python3', [join(agent, 'scripts/memory/mem_index.py'), '--quiet'], { encoding: 'utf8' })
    expect(r.stdout + r.stderr).not.toContain('already running')
  } finally {
    other.kill()
  }
})

test('mem_index still skips while a real mem_index process holds the lock', () => {
  const agent = mkdtempSync(join(tmpdir(), 'mi-'))
  cpSync(join(KIT, 'scripts'), join(agent, 'scripts'), { recursive: true })
  mkdirSync(join(agent, 'wiki'), { recursive: true })
  const lock = join(agent, '.index/.mem_index.lock.d')
  mkdirSync(lock, { recursive: true })
  // a process whose command line names mem_index.py, standing in for a live indexer
  const holder = spawn('python3', ['-c', 'import time; time.sleep(30)', 'mem_index.py'])
  try {
    writeFileSync(join(lock, 'pid'), String(holder.pid))
    const r = spawnSync('python3', [join(agent, 'scripts/memory/mem_index.py'), '--quiet'], { encoding: 'utf8' })
    expect(r.stdout + r.stderr).toContain('already running')
  } finally {
    holder.kill()
  }
})

test('a live holder is still honoured when ps would cut its command line to $COLUMNS', () => {
  const agent = mkdtempSync(join(tmpdir(), 'mi-'))
  cpSync(join(KIT, 'scripts'), join(agent, 'scripts'), { recursive: true })
  mkdirSync(join(agent, 'wiki'), { recursive: true })
  const lock = join(agent, '.index/.mem_index.lock.d')
  mkdirSync(lock, { recursive: true })
  // mem_index.py sits far past column 40 of the holder's command line
  const holder = spawn('python3', ['-c', 'import time; time.sleep(30)', `${'x'.repeat(80)}/mem_index.py`])
  try {
    writeFileSync(join(lock, 'pid'), String(holder.pid))
    const r = spawnSync('python3', [join(agent, 'scripts/memory/mem_index.py'), '--quiet'], {
      encoding: 'utf8',
      env: { ...process.env, COLUMNS: '40' },
    })
    expect(r.stdout + r.stderr).toContain('already running')
  } finally {
    holder.kill()
  }
})
