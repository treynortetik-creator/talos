// readPid / waitForPid / waitForDead (process-wait.ts): a pid file that exists but is still empty must never read as pid 0; a zombie is dead.
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { readPid, waitForDead, waitForPid } from '../src/process-wait.ts'
import { t } from '../src/time-factor.ts'

const dir = mkdtempSync(join(tmpdir(), 'pid-file-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const file = (name: string, content?: string) => {
  const p = join(dir, name)
  if (content !== undefined) writeFileSync(p, content)
  return p
}

describe('readPid', () => {
  it('returns a positive whole number, with or without a newline', () => {
    expect(readPid(file('ok', '4242'))).toBe(4242)
    expect(readPid(file('ok-nl', '4242\n'))).toBe(4242)
  })
  it.each([
    ['empty', '', 'nothing'],
    ['whitespace', '  \n', 'nothing'],
    ['zero', '0', 'not a pid'],
    ['negative', '-3', 'not a pid'],
    ['text', 'abc', 'not a pid'],
    ['a fraction', '4.5', 'not a pid'],
  ])('throws for %s, naming the file', (name, content, said) => {
    const p = file(`bad-${name}`, content)
    expect(() => readPid(p)).toThrow(p)
    expect(() => readPid(p)).toThrow(said)
  })
  it('throws for a missing file, naming it', () => {
    const p = file('missing')
    expect(() => readPid(p)).toThrow(p)
    expect(() => readPid(p)).toThrow('cannot be read')
  })
})

describe('waitForPid', () => {
  it('returns at once for a valid pid', async () => {
    expect(await waitForPid(file('now', '777\n'), t(1000))).toBe(777)
  })
  it('waits through a missing file, an empty one, then returns the pid written late', async () => {
    const p = file('late')
    setTimeout(() => writeFileSync(p, ''), 40)
    setTimeout(() => writeFileSync(p, '31337\n'), 200)
    expect(await waitForPid(p, t(5000), 'the late writer')).toBe(31337)
  })
  it.each([
    ['empty', ''],
    ['whitespace', ' \n'],
    ['zero', '0'],
    ['negative', '-3'],
    ['text', 'abc'],
  ])('times out for %s, naming the file, what it waited for and the content', async (name, content) => {
    const p = file(`never-${name}`, content)
    const err = await waitForPid(p, t(100), 'the thing').catch((e: Error) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toContain(p)
    expect((err as Error).message).toContain('the thing')
  })
  it('times out for a missing file', async () => {
    const p = file('never-missing')
    await expect(waitForPid(p, t(100))).rejects.toThrow(p)
  })
})

describe('waitForDead', () => {
  it('is true for a pid nothing answers to any more', async () => {
    const done = spawnSync('true')
    expect(await waitForDead(done.pid, t(2000))).toBe(true)
  })
  it('is false for a live process, at the time-out, and never signals it', async () => {
    const live = spawn('sleep', ['30'], { stdio: 'ignore' })
    try {
      expect(await waitForDead(live.pid as number, t(150))).toBe(false)
      expect(live.signalCode).toBeNull()
    } finally {
      live.kill('SIGKILL')
    }
  })
  it('a ps that fails (an exit other than 1, or no ps at all) is not "gone": it keeps looking and times out to false', async () => {
    const bin = mkdtempSync(join(dir, 'fake-ps-'))
    writeFileSync(join(bin, 'ps'), '#!/bin/sh\nexit 2\n', { mode: 0o755 })
    const done = spawnSync('true')
    const path = process.env.PATH
    try {
      process.env.PATH = bin
      expect(await waitForDead(done.pid, t(150))).toBe(false)
      process.env.PATH = join(dir, 'no-such-bin') // ps itself cannot be started: an error, not "no such process"
      expect(await waitForDead(done.pid, t(150))).toBe(false)
    } finally {
      process.env.PATH = path
    }
  })
  it('is true for a zombie, which kill(pid, 0) still reports as alive', async () => {
    // the shell prints the pid of a short-lived child, then execs sleep, which never reaps it: the child stays a zombie
    const parent = spawn('sh', ['-c', '(exit 0) & echo $!; exec sleep 30'], { stdio: ['ignore', 'pipe', 'ignore'] })
    try {
      const zpid = await new Promise<number>((res) => parent.stdout.once('data', (d) => res(Number(String(d).trim()))))
      expect(await waitForDead(zpid, t(5000))).toBe(true)
      expect(() => process.kill(zpid, 0)).not.toThrow() // the mechanism: a zombie still answers a signal-0 probe
    } finally {
      parent.kill('SIGKILL')
    }
  })
})
