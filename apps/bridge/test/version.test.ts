// D61: the bridge's version comes from git (cached at start), not from package.json's 0.0.0.
import { describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { UPDATER_GIT_OPTS_LEN } from '../src/updater-git.ts'
import { BRIDGE_COMMIT, BRIDGE_VERSION, resolveVersion, shaOf } from '../src/version.ts'

// the git command is hardened (updater-git.ts): the fake answers by the command itself, after the -c options
const fake = (answers: Record<string, string | undefined>) => (cmd: string, args: string[]) =>
  answers[`${cmd} ${(cmd === 'git' ? args.slice(UPDATER_GIT_OPTS_LEN) : args).join(' ')}`]
const ours = () => true

describe('resolveVersion', () => {
  test('reads git describe and the 7-character commit', () => {
    const r = resolveVersion('/x', {
      env: {},
      exists: ours,
      run: fake({
        'git rev-parse --show-toplevel': '/x',
        'git rev-parse --short=7 HEAD': 'abc1234',
        'git describe --tags --exclude=archive/* --always --dirty': 'abc1234-dirty',
      }),
    })
    expect(r).toEqual({ version: 'abc1234-dirty', commit: 'abc1234' })
  })
})

describe('status and doctor compare the bridge and the relay', () => {
  async function withRelay(version: string, fn: (url: string) => Promise<void>) {
    const srv = Bun.serve({
      port: 0,
      fetch: (req) =>
        new URL(req.url).pathname === '/healthz'
          ? Response.json({ ok: true, version })
          : new Response('no', { status: 404 }),
    })
    try {
      await fn(`http://127.0.0.1:${srv.port}`)
    } finally {
      await srv.stop(true)
    }
  }
  const io = () => {
    const out: string[] = []
    return {
      out,
      io: {
        out: (l: string) => out.push(l),
        err: (l: string) => out.push(l),
        prompt: async () => '',
        sleep: async () => {},
        now: () => Date.now(),
      },
    }
  }

  test('a relay on another commit warns in status (text and json) and in doctor', async () => {
    const { runCli } = await import('../src/cli.ts')
    const { tempHome } = await import('./helpers.ts')
    await withRelay('0123456', async (url) => {
      const env = { TALOS_APP_HOME: tempHome(), TALOS_APP_RELAY_URL: url }
      const a = io()
      expect(await runCli(['status'], a.io, env)).toBe(0)
      expect(a.out.join('\n')).toContain(`bridge version: ${BRIDGE_VERSION}`)
      // shaOf: git gives more than 7 characters when another commit starts the same; what is said and compared is always 7
      expect(a.out.join('\n')).toContain(`WARNING: this Mac runs ${shaOf(BRIDGE_COMMIT)} and the relay runs 0123456`)
      const j = io()
      await runCli(['status', '--json'], j.io, env)
      const parsed = JSON.parse(j.out.join('\n'))
      expect(parsed).toMatchObject({
        bridge_commit: shaOf(BRIDGE_COMMIT),
        relay_version: '0123456',
        version_skew: true,
      })
      const d = io()
      await runCli(['doctor'], d.io, env)
      expect(d.out.some((l) => l.startsWith('warn') && l.includes('bridge and relay versions'))).toBe(true)
    })
  })

  // D61 review: status and doctor are short-lived; the code ON DISK is not the code RUNNING after `talos-app update`.
  describe('against a running bridge that started from another commit', () => {
    const live = (home: string, commit: string | null | undefined) => {
      const { mkdirSync, writeFileSync } = require('node:fs') as typeof import('node:fs')
      mkdirSync(home, { recursive: true })
      writeFileSync(
        join(home, 'status.json'),
        JSON.stringify({
          v: 1,
          pid: process.pid,
          instance: 'i',
          started_at: new Date().toISOString(),
          mode: 'live',
          relay: { connected: true, last_connect_at: null, last_close_code: null },
          queue_depth: 0,
          unseen_oldest_at: null,
          permission_relay: false,
          ...(commit === undefined ? {} : { bridge_commit: commit }),
          updated_at: new Date().toISOString(),
        }),
      )
    }
    test('an update without a restart is not reported as "both at the new commit"', async () => {
      const { runCli } = await import('../src/cli.ts')
      const { tempHome } = await import('./helpers.ts')
      await withRelay(BRIDGE_COMMIT as string, async (url) => {
        const home = tempHome()
        live(home, 'aaaaaaa')
        const env = { TALOS_APP_HOME: home, TALOS_APP_RELAY_URL: url }
        const a = io()
        await runCli(['status'], a.io, env)
        const text = a.out.join('\n')
        expect(text).toContain('started from aaaaaaa')
        expect(text).toContain('Restart the agent')
        expect(text).toContain('bridge version: aaaaaaa (running)')
        expect(text).not.toContain('are both at')
        const j = io()
        await runCli(['status', '--json'], j.io, env)
        expect(JSON.parse(j.out.join('\n'))).toMatchObject({
          bridge_commit: 'aaaaaaa',
          disk_commit: BRIDGE_COMMIT,
          needs_restart: true,
          version_skew: true,
        })
        const d = io()
        await runCli(['doctor'], d.io, env)
        expect(d.out.some((l) => l.startsWith('warn') && l.includes('running code'))).toBe(true)
        expect(d.out.join('\n')).not.toContain(`both at ${shaOf(BRIDGE_COMMIT)}`)
      })
    })
  })
})
