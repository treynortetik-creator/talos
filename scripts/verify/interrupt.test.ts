// The harness scripts leave nothing behind when they are interrupted (SIGTERM, as a time limit or a closing session sends it):
// every process group they started is gone and their temp folders are removed, and a second "@stop-relay" is a no-op. These run the
// REAL scripts as child processes, in a group of their own so a bug that signals "its own group" cannot take the test runner with it.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { killGroup } from '../../packages/testkit/src/pid-guard.ts'
import { t as scaled } from '../../packages/testkit/src/time-factor.ts'

vi.setConfig({ testTimeout: scaled(120_000), hookTimeout: scaled(120_000) })
const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '../..')
const dirs: string[] = []
const pids: number[] = []
afterAll(() => {
  for (const p of pids) {
    try {
      killGroup(p, 'SIGKILL')
    } catch {}
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
/** Stopped: no such process, or a zombie no one has reaped yet (its group was SIGKILLed; on a busy Linux runner the reaper can lag,
 * and `kill(pid, 0)` still succeeds on a zombie). Waits a moment for it, as the kill itself is not instant. */
const zombie = (pid: number) =>
  /^Z/.test(spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim())
const expectGone = async (pid: number) => {
  await until(`process ${pid} to be gone`, () => !alive(pid) || zombie(pid), scaled(5000)).catch(() => {})
  expect(!alive(pid) || zombie(pid)).toBe(true)
}
/** `gone` says why the thing waited on can never happen (its script has exited), with what it printed: the wait ends at once with that. */
const until = async (what: string, f: () => boolean, ms = scaled(60_000), gone?: () => string | undefined) => {
  const end = Date.now() + ms
  while (!f()) {
    const why = gone?.()
    if (why) throw new Error(`${what} never happened: ${why}`)
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 100)) // timing-ok: the gap between polls; the wait is bounded by `ms`
  }
}

function world() {
  const T = mkdtempSync(join(tmpdir(), 'vi-'))
  dirs.push(T)
  const tmp = join(T, 'tmp')
  mkdirSync(tmp)
  const env = {
    ...process.env,
    TMPDIR: tmp,
    TALOS_VERIFY_EVIDENCE_ROOT: join(T, 'ev'),
  } as Record<string, string>
  const start = (script: string, args: string[], extra: Record<string, string> = {}) => {
    const child = spawn('node', [resolve(here, script), ...args], {
      cwd: repo,
      env: { ...env, ...extra },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (child.pid) pids.push(child.pid)
    let out = ''
    child.stdout?.on('data', (d) => {
      out += d
    })
    child.stderr?.on('data', (d) => {
      out += d
    })
    let ended: string | undefined
    const done = new Promise<number | null>((r) =>
      child.on('close', (code, signal) => {
        ended = `the script exited (${code === null ? `signal ${signal}` : `code ${code}`})`
        r(code)
      }),
    )
    /** What the script printed, for a message: the folders and home paths replaced, the last 2000 characters. */
    const shown = () => {
      const text = [
        [T, '<temp>'],
        [repo, '<repo>'],
        [homedir(), '<home>'],
      ].reduce((t, [from, to]) => (from ? t.split(from).join(to as string) : t), out.trim())
      return text.length > 2000 ? `...${text.slice(-2000)}` : text
    }
    const outputOf = () => (shown() ? `\n${shown()}` : ' (it printed nothing)')
    /** Waits for something the script does: ends at once when the script has exited, and always says what it printed. */
    const waitFor = (what: string, f: () => boolean, ms?: number) =>
      until(what, f, ms, () => (ended ? `${ended}.${outputOf()}` : undefined)).catch((e: Error) => {
        throw new Error(e.message.startsWith('timed out') ? `${e.message}.${outputOf()}` : e.message)
      })
    return { child, done, output: () => out, shown, until: waitFor }
  }
  return { T, tmp, env, start, leftovers: (prefix: string) => readdirSync(tmp).filter((n) => n.startsWith(prefix)) }
}

describe('SIGTERM mid-run', () => {
  it('bridge-run: the step it runs and its temp folder are gone, and it exits 143', async () => {
    const w = world()
    const pidFile = join(w.T, 'step.pid')
    const r = w.start('bridge-run.mjs', [
      '--worktree',
      repo,
      '--label',
      'before',
      '--route',
      'sigtest',
      '--run',
      `sleep 60 & echo $! > '${pidFile}'; wait`,
    ])
    await r.until('the step to start', () => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '')
    const step = Number(readFileSync(pidFile, 'utf8').trim())
    expect(alive(step)).toBe(true)
    expect(w.leftovers('talos-verify-bridge-')).toHaveLength(1)
    r.child.kill('SIGTERM')
    expect(await r.done).toBe(143)
    await expectGone(step)
    expect(w.leftovers('talos-verify-bridge-')).toEqual([])
  })
})
