// The trace helper's own rules: the machine is masked the same on every OS, and a golden nobody compared is a failure.
import { describe, expect, it } from 'bun:test'
import { maskMachine, uncompared } from './trace.ts'

describe('masking the machine out of a trace', () => {
  it('numbers each temp folder, and gives the same text for a Linux tmpdir and a Mac one that realpath lengthens', () => {
    const linux = maskMachine(
      JSON.stringify({ cwd: '/tmp/tbrun-a1/tcap-x', again: '/tmp/tbrun-a1/tcap-x', other: '/tmp/tbrun-a1/y' }),
      {
        home: '/tmp/home-1',
        tmp: '/tmp/tbrun-a1',
        realTmp: '/tmp/tbrun-a1',
      },
    )
    // a Mac: tmpdir() is /var/folders/xx/T, its realpath /private/var/folders/xx/T, and scenarios use both spellings
    const mac = maskMachine(
      JSON.stringify({
        cwd: '/private/var/folders/xx/T/tcap-x',
        again: '/private/var/folders/xx/T/tcap-x',
        other: '/var/folders/xx/T/y',
      }),
      { home: '/var/folders/xx/T/home-1', tmp: '/var/folders/xx/T', realTmp: '/private/var/folders/xx/T' },
    )
    expect(JSON.parse(linux)).toEqual({ cwd: '<TMP:1>', again: '<TMP:1>', other: '<TMP:2>' })
    expect(JSON.parse(mac)).toEqual({ cwd: '<TMP:1>', again: '<TMP:1>', other: '<TMP:2>' })
    expect(mac).not.toContain('/private')
  })

  it('takes the scenario’s own home out first', () => {
    const out = maskMachine(JSON.stringify({ file: '/tmp/t/home-9/workers.json' }), {
      home: '/tmp/t/home-9',
      tmp: '/tmp/t',
      realTmp: '/tmp/t',
    })
    expect(JSON.parse(out)).toEqual({ file: '<HOME>/workers.json' })
  })
})

describe('goldens nobody compared', () => {
  const names = ['a > one', 'a > two', 'a > two #2', 'a > three']
  it('are reported', () => {
    expect(uncompared(names, (n) => n === 'a > one', new Set())).toEqual(['a > two', 'a > two #2', 'a > three'])
  })
  it('are not, when the scenario was skipped on this machine (it.skipIf), whatever its number', () => {
    expect(uncompared(names, (n) => n === 'a > one', new Set(['a > two', 'a > three']))).toEqual([])
  })
  it('none missed, none reported', () => {
    expect(uncompared(names, () => true, new Set())).toEqual([])
  })
})
