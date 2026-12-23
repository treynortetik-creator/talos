// A running process's start environment on a Mac: the KERN_PROCARGS2 buffer parser, a real read, and the adopted-Main planner path.
import { describe, expect, it } from 'bun:test'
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
