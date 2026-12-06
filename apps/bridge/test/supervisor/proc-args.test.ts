// A running process's start environment on a Mac: the KERN_PROCARGS2 buffer parser, a real read, and the adopted-Main planner path.
import { describe, expect, it, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { adoptedMainEnv, processEnviron } from '../../src/supervisor/launch-env.ts'
import { parseProcArgs2Environ } from '../../src/supervisor/proc-args.ts'
import { mainRead, mainSettingsRefusal } from '../../src/supervisor/workers-wiring.ts'

/** Build a PROCARGS2 buffer: int32 argc, exec path, NUL padding, argv strings, env strings, an empty string, then apple strings. */
function procargs(opts: { argc?: number; argv?: string[]; env?: string[]; cut?: number; pad?: number }): Buffer {
  const argv = opts.argv ?? ['claude', '--x']
  const head = Buffer.alloc(4)
  head.writeInt32LE(opts.argc ?? argv.length)
  const strs = (a: string[]) => a.map((s) => `${s}\0`).join('')
  const body = Buffer.from(
    `/usr/local/bin/claude\0${'\0'.repeat(opts.pad ?? 3)}${strs(argv)}${strs(opts.env ?? [])}\0executable_path=/usr/local/bin/claude\0`,
  )
  const all = Buffer.concat([head, body])
  return opts.cut === undefined ? all : all.subarray(0, opts.cut)
}

describe('parseProcArgs2Environ', () => {
  it('reads the env strings after argv, a value with = or spaces kept whole', () => {
    const buf = procargs({ env: ['PATH=/usr/bin', 'X=a=b', 'MSG=hello  big world', 'EMPTY='] })
    expect(parseProcArgs2Environ(buf)).toEqual({
      PATH: '/usr/bin',
      X: 'a=b',
      MSG: 'hello  big world',
      EMPTY: '',
    })
  })
  it('does not mistake an argv string with = for an env entry, and stops at the empty string (apple strings are not env)', () => {
    const env = parseProcArgs2Environ(procargs({ argv: ['claude', 'A=1'], env: ['B=2'] }))
    expect(env).toEqual({ B: '2' })
  })
  it('a process with no env is an empty environment, not null', () => {
    expect(parseProcArgs2Environ(procargs({ env: [] }))).toEqual({})
  })
  it('argc larger than the argv strings present is null', () => {
    expect(parseProcArgs2Environ(procargs({ argc: 9, argv: ['claude'], env: [] }))).toBeNull()
  })
  it('a negative or absurd argc is null', () => {
    expect(parseProcArgs2Environ(procargs({ argc: -1 }))).toBeNull()
    expect(parseProcArgs2Environ(procargs({ argc: 1_000_000 }))).toBeNull()
  })
  it('a buffer cut anywhere before the env is complete is null', () => {
    const full = procargs({ env: ['PATH=/usr/bin', 'HOME=/home/alex'] })
    const envStart = full.indexOf('PATH=')
    const envEnd = full.indexOf('HOME=/home/alex') + 'HOME=/home/alex'.length // before its NUL
    for (const cut of [0, 3, 4, 10, envStart - 1, envStart + 3, envEnd])
      expect([cut, parseProcArgs2Environ(procargs({ env: ['PATH=/usr/bin', 'HOME=/home/alex'], cut }))]).toEqual([
        cut,
        null,
      ])
  })
})

describe('processEnviron on a Mac', () => {
  it('uses the PROCARGS2 reader there, and never /proc', () => {
    const paths: string[] = []
    const env = processEnviron(4242, (p) => (paths.push(p), Buffer.alloc(0)), {
      platform: 'darwin',
      procArgs2: (pid) => (pid === 4242 ? procargs({ env: ['HOME=/home/alex'] }) : null),
    })
    expect(paths).toEqual([])
    expect(env).toEqual({ HOME: '/home/alex' })
  })
  it('an unreadable or malformed buffer is null (fails closed)', () => {
    expect(processEnviron(4242, undefined, { platform: 'darwin', procArgs2: () => null })).toBeNull()
    expect(
      processEnviron(4242, undefined, { platform: 'darwin', procArgs2: () => procargs({ env: ['A=1'], cut: 9 }) }),
    ).toBeNull()
    expect(
      processEnviron(4242, undefined, {
        platform: 'darwin',
        procArgs2: () => {
          throw new Error('EPERM')
        },
      }),
    ).toBeNull()
  })
  it('Linux still reads /proc/<pid>/environ', () => {
    const seen: string[] = []
    processEnviron(7, (p) => (seen.push(p), Buffer.from('A=1\0')), { platform: 'linux' })
    expect(seen).toEqual(['/proc/7/environ'])
  })
  // skip: KERN_PROCARGS2 exists on macOS only
  test.skipIf(process.platform !== 'darwin')('reads a real child’s start environment by pid', async () => {
    // not /bin/sleep: the kernel hides the environment of Apple's own (platform) binaries, and says so by sending none
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      env: { PATH: '/usr/bin:/bin', TALOS_PROBE: 'a=b c  d', TALOS_EMPTY: '' },
      stdio: 'ignore',
    })
    try {
      expect(child.pid).toBeGreaterThan(1)
      let env: Record<string, string> | null = null
      for (let n = 0; n < 50 && !env; n++) {
        env = processEnviron(child.pid as number)
        if (!env) await new Promise((r) => setTimeout(r, 20))
      }
      expect(env).toMatchObject({ PATH: '/usr/bin:/bin', TALOS_PROBE: 'a=b c  d', TALOS_EMPTY: '' })
    } finally {
      child.kill('SIGKILL')
    }
  })
  // skip: macOS only
  test.skipIf(process.platform !== 'darwin')('a pid that is gone is null', () => {
    expect(processEnviron(2_000_000_000)).toBeNull()
  })
})

describe('an adopted Main on a Mac', () => {
  it('with a readable environment is known, and a thread session is not refused as main_env_unknown', () => {
    const audits: string[] = []
    const real = processEnviron(4242, undefined, {
      platform: 'darwin',
      procArgs2: () => procargs({ env: ['HOME=/home/alex', 'CLAUDE_CODE_SAFE_MODE=0'] }),
    })
    const got = adoptedMainEnv(
      4242,
      {
        processEnv: () => real,
        audit: (e) => void audits.push(e),
        config: () => ({ env: {} }),
        loginEnv: () => ({}),
      },
      () => true,
    )
    expect(got.known).toBe(true)
    expect(audits).toEqual([])
    expect(got.env.__TALOS_MAIN_ENV_UNKNOWN__).toBeUndefined()
    const refusals: string[] = []
    const i = {
      mainArgs: () => [],
      agentDir: '/home/alex/agent',
      audit: (_e: string, f?: Record<string, string>) => void refusals.push(f?.why ?? ''),
    }
    // biome-ignore lint/suspicious/noExplicitAny: a planner stub with only what the refusal reads
    const r = mainSettingsRefusal(i as any, 'trip', mainRead(i as any, got.env))
    expect(refusals).not.toContain('main_env_unknown')
    expect(r?.detail ?? '').not.toContain("environment can't be read")
  })
})
