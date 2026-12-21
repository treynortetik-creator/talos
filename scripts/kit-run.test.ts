// gate-reads: kit/scripts/*
// Tests for the kit script runner itself (scripts/kit-run.ts): a hanging script must be stopped with its children, its partial
// output reported, and its temp folder removed. Also the known-skips list.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { classifySkips, failureReport, KNOWN_SKIPS, kitLaneScripts, runScript } from './kit-run.ts'

const dirs: string[] = []
function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), 'kr-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const envFor = (extra: Record<string, string>) => (home: string, tmp: string) => ({
  PATH: process.env.PATH ?? '',
  HOME: home,
  TMPDIR: tmp,
  ...extra,
})

describe('runScript', () => {
  it('stops a hanging script and its grandchild, keeps the partial output and removes the temp folder', async () => {
    const dir = scratch()
    const pidFile = join(dir, 'child.pid')
    const script = join(dir, 'hang.sh')
    writeFileSync(script, 'echo partial-output\nsleep 600 &\necho $! > "$PIDFILE"\nwait\n')
    const tmpRoot = scratch()
    const started = Date.now()
    const r = await runScript(script, { cwd: dir, timeoutMs: 1500, env: envFor({ PIDFILE: pidFile }), tmpRoot })
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(r.timedOut).toBe(true)
    expect(r.code).not.toBe(0)
    expect(r.out).toContain('partial-output')
    expect(r.out).toContain('killed after')
    const childPid = Number(readFileSync(pidFile, 'utf8').trim())
    expect(childPid).toBeGreaterThan(1)
    // give the kernel a moment to reap the killed process
    for (let i = 0; i < 20 && alive(childPid); i++) await new Promise((res) => setTimeout(res, 50))
    expect(alive(childPid)).toBe(false)
    expect(readdirSync(tmpRoot)).toEqual([])
  })

  it('removes the temp folder and reports the exit code of a script that fails fast', async () => {
    const dir = scratch()
    const script = join(dir, 'fail.sh')
    writeFileSync(script, 'echo nope\nexit 3\n')
    const tmpRoot = scratch()
    const r = await runScript(script, { cwd: dir, timeoutMs: 5000, env: envFor({}), tmpRoot })
    expect(r).toMatchObject({ code: 3, timedOut: false })
    expect(r.out).toContain('nope')
    expect(readdirSync(tmpRoot)).toEqual([])
  })

  it('kills a background child a finished script left behind', async () => {
    const dir = scratch()
    const pidFile = join(dir, 'child.pid')
    const script = join(dir, 'leak.sh')
    writeFileSync(script, 'sleep 600 >/dev/null 2>&1 &\necho $! > "$PIDFILE"\nexit 0\n')
    const r = await runScript(script, {
      cwd: dir,
      timeoutMs: 5000,
      env: envFor({ PIDFILE: pidFile }),
      tmpRoot: scratch(),
    })
    expect(r.code).toBe(0)
    const childPid = Number(readFileSync(pidFile, 'utf8').trim())
    for (let i = 0; i < 20 && alive(childPid); i++) await new Promise((res) => setTimeout(res, 50))
    expect(alive(childPid)).toBe(false)
  })
})

describe('kitLaneScripts', () => {
  it("lists every test-*.sh and always self-test.sh, the kit's own install-then-check gate, which a kit change must not outrun", () => {
    const dir = scratch()
    for (const f of ['test-b.sh', 'test-a.sh', 'helper.sh', 'test-c.txt']) writeFileSync(join(dir, f), 'exit 0\n')
    expect(kitLaneScripts(dir)).toEqual(['self-test.sh', 'test-a.sh', 'test-b.sh'])
    expect(kitLaneScripts(join(import.meta.dirname, '../kit/scripts'))).toContain('self-test.sh')
  })

  it('a failing self-test.sh, or a missing one, fails the lane: every member runs and each non-zero exit shows', async () => {
    const dir = scratch()
    writeFileSync(join(dir, 'test-a.sh'), 'exit 0\n')
    const lane = async () => {
      const codes: Record<string, number | null> = {}
      for (const name of kitLaneScripts(dir)) {
        const r = await runScript(join(dir, name), { cwd: dir, timeoutMs: 5000, env: envFor({}), tmpRoot: scratch() })
        codes[name] = r.code
      }
      return codes
    }
    writeFileSync(join(dir, 'self-test.sh'), 'echo "  FAIL  a check"\nexit 1\n')
    expect(await lane()).toEqual({ 'self-test.sh': 1, 'test-a.sh': 0 })
    rmSync(join(dir, 'self-test.sh'))
    expect((await lane())['self-test.sh']).not.toBe(0) // deleting it does not drop it from the lane
    writeFileSync(join(dir, 'self-test.sh'), 'exit 0\n')
    expect(await lane()).toEqual({ 'self-test.sh': 0, 'test-a.sh': 0 })
  })
})

describe('known skips', () => {
  it('lists the kit harden skip with its reason', () => {
    const r = classifySkips(
      'test-jobs.sh',
      "  ok   x\n  skip harden test (needs the kit's git history for the 1.1.1 files)\n",
    )
    expect(r).toHaveLength(1)
    expect(r[0]?.reason).toMatch(/git history/)
  })

  it('reports a skip line nobody listed as unlisted, and the same line from another script too', () => {
    expect(classifySkips('test-jobs.sh', '  skip something new\n')[0]?.reason).toBeUndefined()
    expect(
      classifySkips('test-hooks.sh', "  skip harden test (needs the kit's git history)\n")[0]?.reason,
    ).toBeUndefined()
  })

  it('every listed skip names a kit test script that exists', () => {
    const names = readdirSync(join(import.meta.dirname, '../kit/scripts'))
    for (const k of KNOWN_SKIPS) expect(names).toContain(k.script)
  })
})

describe('failure report', () => {
  const noise = Array.from({ length: 200 }, (_, i) => `  ok   check ${i}`)

  it('keeps every FAIL line (with its detail) even when 200 lines follow it, plus the last 40 lines', () => {
    const out = [
      '  FAIL first',
      '       why first',
      ...noise,
      '  FAIL second',
      ...noise,
      '  update: PASS 400 FAIL 2',
    ].join('\n')
    const r = failureReport(out)
    expect(r).toContain('  FAIL first')
    expect(r).toContain('       why first')
    expect(r).toContain('  FAIL second')
    expect(r).toContain('update: PASS 400 FAIL 2')
    expect(r).not.toContain('check 5\n')
  })

  it("keeps the deeper lines that say why under a FAIL above the tail (self-test.sh's 8-space `|` lines)", () => {
    const out = [
      '  FAIL upgrade.sh exited 1 on a dirty install',
      '        | PROTECTED FILES WERE CHANGED. This is a bug in the upgrade, not in your folder:',
      '        |     DELETED  .git/objects/7f/81897c',
      ...Array.from({ length: 60 }, (_, i) => `check ${i}`),
    ].join('\n')
    const r = failureReport(out)
    expect(r).toContain('        | PROTECTED FILES WERE CHANGED')
    expect(r).toContain('        |     DELETED  .git/objects/7f/81897c')
  })

  it('does not repeat a FAIL line that is already in the tail', () => {
    const r = failureReport(['  ok   a', '  FAIL b', '       why b'].join('\n'))
    expect(r.split('\n').filter((l) => l.includes('FAIL b'))).toHaveLength(1)
  })
})
