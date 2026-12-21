// gate-reads: apps/*.ts apps/*.tsx e2e/*.ts e2e/*.tsx scripts/*.ts scripts/*.tsx packages/testkit/test/*.ts vitest.leak-guard.ts apps/bridge/test/preload-leak-guard.ts
// ci-requires: tmux
// The tmux servers a test run owns (src/tmux-owned.ts): a run that is killed leaves none behind, the leak guard's look names one a test
// forgot, and every test takes its socket names from the helper, so neither can be stepped around.
import { spawn, spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { killPid } from '../src/pid-guard.ts'
import { t } from '../src/time-factor.ts'
import { ownTmuxSocket, testTmuxSocket, tmuxLeftovers } from '../src/tmux-owned.ts'

const here = fileURLToPath(new URL('.', import.meta.url))
const root = join(here, '../../..')
const haveTmux = spawnSync('tmux', ['-V']).status === 0
const tmux = (socket: string, ...a: string[]) => spawnSync('tmux', ['-L', socket, '-f', '/dev/null', ...a])
const up = (socket: string) => tmux(socket, 'list-sessions').status === 0
const made: string[] = []
afterAll(() => {
  for (const s of made) tmux(s, 'kill-server')
})

describe('the tmux servers a test run owns', () => {
  it('only a test or sandbox socket name can be owned', () => {
    for (const bad of ['talos', 'default', 'talos-live', 'mine', 'talos-test-a b', "talos-test-a'"])
      expect(() => ownTmuxSocket(bad), bad).toThrow('not a test tmux socket name')
  })

  // skip: needs tmux on this machine
  it.skipIf(!haveTmux)('a run that is killed with SIGKILL leaves no server behind', async () => {
    const mod = pathToFileURL(join(here, '../src/tmux-owned.ts')).href
    const code = `
      const { spawnSync } = await import('node:child_process')
      const { testTmuxSocket } = await import(${JSON.stringify(mod)})
      const s = testTmuxSocket('killed-' + process.pid)
      spawnSync('tmux', ['-L', s, '-f', '/dev/null', 'new-session', '-d', '-s', 'x', 'sleep 120'])
      console.log(s)
      setTimeout(() => {}, 120_000) // timing-ok: the run that gets killed
    `
    const child = spawn(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e', code], {
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    const socket = await new Promise<string>((done) => child.stdout.once('data', (d) => done(String(d).trim())))
    made.push(socket)
    expect(up(socket), 'control: the server is up').toBe(true)
    killPid(child.pid, 'SIGKILL')
    await vi.waitUntil(() => !up(socket), { timeout: t(20_000), interval: 50 })
  })

  // skip: needs tmux on this machine
  it.skipIf(!haveTmux)('a server a test did not end is named, ended, and named only once', () => {
    const forgot = testTmuxSocket(`forgot-${process.pid}`)
    const ended = testTmuxSocket(`ended-${process.pid}`)
    made.push(forgot, ended)
    for (const s of [forgot, ended]) expect(tmux(s, 'new-session', '-d', '-s', 'x', 'sleep 120').status).toBe(0)
    tmux(ended, 'kill-server')
    expect(tmuxLeftovers()).toEqual([`tmux server left running on -L ${forgot} (kill it in afterEach/afterAll)`])
    expect(up(forgot)).toBe(false)
    expect(tmuxLeftovers()).toEqual([])
  })

  it('both leak guards look for a server left behind', () => {
    for (const f of ['vitest.leak-guard.ts', 'apps/bridge/test/preload-leak-guard.ts'])
      expect(readFileSync(join(root, f), 'utf8'), f).toContain('tmuxLeftovers()')
  })

  it('no test makes a socket name of its own: they come from testTmuxSocket', () => {
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        if (['node_modules', 'dist', 'test-results', 'traces'].includes(e.name)) return []
        const p = join(dir, e.name)
        return e.isDirectory() ? files(p) : /\.tsx?$/.test(e.name) ? [p] : []
      })
    const own = ['packages/testkit/test/tmux-prefix.test.ts', 'packages/testkit/test/tmux-owned.test.ts']
    const bare = ['apps', 'e2e', 'scripts', 'packages/testkit/test']
      .flatMap((d) => files(join(root, d)))
      .filter((f) => /tmuxTestPrefix\(/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(root, f))
      .filter((f) => !own.includes(f))
    expect(bare).toEqual([])
  })
})
