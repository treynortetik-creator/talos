// The KERN_PROCARGS2 reader (proc-args.ts) against the real kernel on a Mac: the other tests drive the parser with crafted buffers and
// processEnviron with a stand-in reader; these read live processes, so the bun:ffi sysctl call itself is proven.
import { afterEach, describe, expect, it } from 'bun:test'
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { processEnviron } from '../../src/supervisor/launch-env.ts'
import { readProcArgs2 } from '../../src/supervisor/proc-args.ts'

/** A process of another user (root) to read, other than launchd (pid 1 is refused before the kernel is asked). */
const rootPid = (): number | undefined => {
  const out = execFileSync('/bin/ps', ['-axo', 'pid=,uid='], { encoding: 'utf8' })
  for (const line of out.split('\n')) {
    const [pid, uid] = line.trim().split(/\s+/).map(Number)
    if (uid === 0 && pid !== undefined && pid > 1) return pid
  }
  return undefined
}

// skip: sysctl KERN_PROCARGS2 exists only on a Mac; proc-args.test.ts covers the parser everywhere
describe.skipIf(process.platform !== 'darwin')('the PROCARGS2 reader against the real kernel', () => {
  const kids: ChildProcess[] = []
  afterEach(() => {
    for (const k of kids.splice(0)) if (k.pid) k.kill('SIGKILL')
  })
  // not /bin/sleep: the kernel withholds the environment of a hardened Apple platform binary, even from its own user; Main (claude)
  // is not one, so a child of this runtime stands in for it
  const sleeper = async (env: Record<string, string>) => {
    const k = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { env, stdio: 'ignore' })
    kids.push(k)
    await new Promise((r) => k.once('spawn', r))
    return k
  }

  it("a child's environment comes back whole (a value with = kept)", async () => {
    const mark = randomUUID()
    const k = await sleeper({ TEST_MARK: mark, TEST_EQ: 'a=b' })
    const env = processEnviron(k.pid as number)
    expect(env?.TEST_MARK).toBe(mark)
    expect(env?.TEST_EQ).toBe('a=b')
  })

  it("this process's own environment is readable", () => {
    expect(processEnviron(process.pid)?.HOME).toBe(process.env.HOME)
  })

  it("another user's process is refused by the kernel itself: null", () => {
    const pid = rootPid()
    expect(pid).toBeDefined()
    expect(readProcArgs2(pid as number)).toBeNull()
    expect(processEnviron(pid as number)).toBeNull()
  })

  it('a pid that has exited is null', async () => {
    const k = await sleeper({ A: '1' })
    const pid = k.pid as number
    k.kill('SIGKILL')
    await new Promise((r) => k.once('exit', r))
    expect(readProcArgs2(pid)).toBeNull()
    expect(processEnviron(pid)).toBeNull()
  })
})
