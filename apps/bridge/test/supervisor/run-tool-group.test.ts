// runTool's time limit ends the whole process group (review R1-2): a child that keeps stdout open used to hold runTool until it
// ended by itself, and with it everything waiting on the read.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runTool } from '../../src/supervisor/proc.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('runTool', () => {
  test('at its limit a grandchild holding the pipes is killed too, and runTool returns', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'talos-runtool-'))
    dirs.push(dir)
    const pidFile = join(dir, 'grandchild.pid')
    // the shell starts a long sleep that inherits stdout, writes its pid, and waits for it
    const r = await runTool(
      ['/bin/sh', '-c', `sleep 120 & echo $! > "${pidFile}"; wait`],
      { PATH: '/usr/bin:/bin' },
      300,
    )
    expect(r.timedOut).toBe(true)
    const grandchild = Number(readFileSync(pidFile, 'utf8').trim())
    // killed but not yet reaped by init is a zombie: dead all the same
    let alive = true
    try {
      alive = !/^\d+ \(.*\) Z /.test(readFileSync(`/proc/${grandchild}/stat`, 'utf8'))
    } catch {
      alive = false
    }
    if (alive) process.kill(grandchild, 'SIGKILL') // never leave it behind, whatever the result
    expect(alive).toBe(false)
  })

  test('an ordinary tool still returns its output and status', async () => {
    const r = await runTool(['/bin/sh', '-c', 'echo hi; exit 3'], { PATH: '/usr/bin:/bin' })
    expect(r).toMatchObject({ ok: false, status: 3, out: 'hi\n', timedOut: false })
  })
})
