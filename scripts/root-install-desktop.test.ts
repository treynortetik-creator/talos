// The root ./install.sh: the Mac app launches this agent (desktop.json). Harness: root-install-harness.ts.
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { DESKTOP_JSON, firstInstall, flag, MOD, mac, run, type Sandbox } from './root-install-harness.ts'

vi.setConfig({ testTimeout: scaled(180_000) }) // whole installs

describe('root install.sh', () => {
  describe('the Mac app launches this agent (desktop.json)', () => {
    const dir = (sb: Sandbox) => join(sb.home, 'Library', 'Application Support', 'Talos')
    const put = (sb: Sandbox, text: string) => {
      mkdirSync(dir(sb), { recursive: true })
      writeFileSync(DESKTOP_JSON(sb), text)
    }
    const backups = (sb: Sandbox) => readdirSync(dir(sb)).filter((n) => n.includes('.bak'))
    /** A Mac with the agent installed and no app yet, made once: every test below is the run that adds the app. */
    const base = () => {
      const { sb, first } = firstInstall(['--no-app', '--yes'], mac)
      expect(first.code, first.out).toBe(0)
      return sb
    }
    const app = (sb: Sandbox, ...flags: string[]) => {
      const r = run(sb, ['--yes', ...flags], mac)
      expect(r.code, r.out).toBe(0)
      return r
    }

    it('a running app, or a file for a different agent folder: nothing is written, the existing agent is preserved', () => {
      const sb = base()
      const text = '{"v":1,"agent_dir":"~/talos-agent","args":["--model","opus"]}\n'
      put(sb, text)
      writeFileSync(flag(sb, 'app-running'), '')
      app(sb, '--no-relay-wait')
      expect(readFileSync(DESKTOP_JSON(sb), 'utf8')).toBe(text)
      rmSync(flag(sb, 'app-running'))
      const other = '{"v":1,"agent_dir":"/home/alex/other-agent","args":["--model","opus"]}\n'
      put(sb, other)
      app(sb)
      expect(readFileSync(DESKTOP_JSON(sb), 'utf8')).toBe(other)
      expect(backups(sb)).toEqual([])
    })

    it('an existing file, app not running: merges, keeps every other key, backs up first, mode 0600', () => {
      const sb = base()
      const old = {
        v: 1,
        agent_dir: '~/talos-agent',
        args: ['--model', 'opus', '--dangerously-load-development-channels', 'server:talos-app'],
        env: { FOO: 'bar' },
        hotkeys: { compose: 'ctrl+opt+space' },
        future_key: { nested: [1, 2] },
      }
      const oldText = `${JSON.stringify(old, null, 2)}\n`
      put(sb, oldText)
      app(sb)
      const cfg = JSON.parse(readFileSync(DESKTOP_JSON(sb), 'utf8'))
      expect(cfg.args).toEqual([...old.args, '--plugin-dir', MOD])
      expect(cfg.env).toEqual({ FOO: 'bar' })
      expect(cfg.future_key).toEqual({ nested: [1, 2] })
      expect(cfg.agent_dir).toBe('~/talos-agent')
      expect(statSync(DESKTOP_JSON(sb)).mode & 0o777).toBe(0o600)
      expect(backups(sb)).toHaveLength(1)
      expect(readFileSync(join(dir(sb), backups(sb)[0] as string), 'utf8')).toBe(oldText)
    })
  })
})
