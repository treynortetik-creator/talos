// The root ./install.sh: the Mac app launches this agent (desktop.json). Harness: root-install-harness.ts.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { calls, DESKTOP_JSON, FLAGS, firstInstall, flag, MOD, mac, run, type Sandbox } from './root-install-harness.ts'

vi.setConfig({ testTimeout: scaled(180_000) }) // whole installs

describe('root install.sh', () => {
  describe('the Mac app launches this agent (desktop.json)', () => {
    const dir = (sb: Sandbox) => join(sb.home, 'Library', 'Application Support', 'Talos')
    const put = (sb: Sandbox, text: string) => {
      mkdirSync(dir(sb), { recursive: true })
      writeFileSync(DESKTOP_JSON(sb), text)
    }
    const backups = (sb: Sandbox) => readdirSync(dir(sb)).filter((n) => n.includes('.bak'))
    const settings = (sb: Sandbox, out: string) => {
      expect(out).toContain('Settings')
      expect(out).toContain(sb.agent)
      expect(out).toContain(`--plugin-dir ${MOD}`)
      expect(out).toContain('--dangerously-load-development-channels server:talos-app')
    }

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

    it('a missing desktop.json, or a link that leads nowhere, is not made: the exact Settings change is printed, with the reason', () => {
      const sb = base()
      const r = app(sb)
      expect(existsSync(dir(sb))).toBe(false)
      settings(sb, r.out)
      expect(r.out).toContain('pre-setup')
      expect(calls(sb)).toContain('app-install.sh --no-open --no-quit') // it never quits a running app, and waits for the relay
      mkdirSync(dir(sb), { recursive: true })
      const target = join(sb.root, 'nowhere.json')
      symlinkSync(target, DESKTOP_JSON(sb))
      settings(sb, app(sb).out)
      expect(existsSync(target)).toBe(false)
      expect(lstatSync(DESKTOP_JSON(sb)).isSymbolicLink()).toBe(true)
    })

    it('the desktop installer stopping for the relay (exit 8) is said as that, not as a generic failure', () => {
      const sb = base()
      writeFileSync(
        join(sb.desktop, 'install.sh'),
        '#!/bin/sh\necho "install: stopped, nothing was installed: the relay is still on version a1 while this build is b2" >&2\nexit 8\n',
      )
      const r = run(sb, ['--yes'], mac)
      expect(r.code, r.out).not.toBe(0)
      expect(r.out).toContain('the relay is still on version a1 while this build is b2')
      expect(r.out).toContain('the Mac app was built but not installed: the relay does not serve this build yet')
      expect(r.out).toContain('--no-relay-wait')
      expect(r.out).not.toContain('installing the Mac app failed')
    })

    it('a running app, or a file for a different agent folder: nothing is written, the Settings change and the reason are printed', () => {
      const sb = base()
      const text = '{"v":1,"agent_dir":"~/talos-agent","args":["--model","opus"]}\n'
      put(sb, text)
      writeFileSync(flag(sb, 'app-running'), '')
      const running = app(sb, '--no-relay-wait')
      expect(readFileSync(DESKTOP_JSON(sb), 'utf8')).toBe(text)
      settings(sb, running.out)
      expect(running.out).toContain('overwrites')
      expect(running.out).toContain('next app start') // the update is said to wait for that, and from where it runs now
      expect(running.out).toContain('/home/alex/Applications/Talos.app')
      expect(calls(sb)).toContain('app-install.sh --no-open --no-quit --no-relay-wait')
      expect(calls(sb).filter((c) => c.startsWith('osascript') && /quit/.test(c))).toEqual([])
      rmSync(flag(sb, 'app-running'))
      const other = '{"v":1,"agent_dir":"/home/alex/other-agent","args":["--model","opus"]}\n'
      put(sb, other)
      const r = app(sb)
      expect(readFileSync(DESKTOP_JSON(sb), 'utf8')).toBe(other)
      expect(r.out).toContain('/home/alex/other-agent')
      settings(sb, r.out)
      expect(backups(sb)).toEqual([])
    })

    it('an existing file, app not running: merges, keeps every other key, backs up first, mode 0600, rerun is a no-op', () => {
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
      mkdirSync(join(sb.home, 'Applications', 'Talos.app'), { recursive: true })
      expect(app(sb).out).toContain('Nothing to change')
      expect(backups(sb)).toHaveLength(1)
    })

    it('a malformed file is left byte-identical, with a plain message and no traceback', () => {
      const sb = base()
      for (const [text, word] of [
        ['{ not json', 'not valid JSON'],
        ['[1,2]\n', 'not a JSON object'],
        ['{"v":1,"agent_dir":7,"args":[]}\n', 'agent_dir'],
        ['{"v":1,"agent_dir":"~/talos-agent","args":[1]}\n', 'args'],
      ] as const) {
        put(sb, text)
        const r = app(sb)
        expect(readFileSync(DESKTOP_JSON(sb), 'utf8')).toBe(text)
        expect(r.out, text).toContain(word)
        expect(r.out).not.toContain('Traceback')
        settings(sb, r.out)
      }
      expect(backups(sb)).toEqual([])
    })

    it('a symlinked desktop.json: the target is updated and the link stays a link', () => {
      const sb = base()
      mkdirSync(dir(sb), { recursive: true })
      const real = join(sb.root, 'dotfiles', 'desktop.json')
      mkdirSync(join(sb.root, 'dotfiles'))
      writeFileSync(real, '{"v":1,"agent_dir":"~/talos-agent","args":[]}\n')
      symlinkSync(real, DESKTOP_JSON(sb))
      app(sb)
      expect(readlinkSync(DESKTOP_JSON(sb))).toBe(real)
      expect(JSON.parse(readFileSync(real, 'utf8')).args).toEqual(FLAGS)
    })
  })
})
