// The root ./install.sh --no-app --repoint and desktop.json: a file copied from another Mac names that Mac's clone, so the path to
// the Talos mod is moved to this clone even when no app is built. Harness: root-install-harness.ts.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { calls, DESKTOP_JSON, firstInstall, flag, MOD, mac, run, type Sandbox } from './root-install-harness.ts'

const OLD = '/home/alex/old-mac/talos/plugins/talos-app-mod'
const CH = ['--dangerously-load-development-channels', 'server:talos-app']
const dir = (sb: Sandbox) => join(sb.home, 'Library', 'Application Support', 'Talos')
const backups = (sb: Sandbox) => readdirSync(dir(sb)).filter((n) => n.includes('.bak'))
const read = (sb: Sandbox) => readFileSync(DESKTOP_JSON(sb), 'utf8')

const agent = () => {
  const { sb, first } = firstInstall(['--no-app', '--yes'], mac)
  expect(first.code, first.out).toBe(0)
  return sb
}
/** This desktop.json, as its text. */
function put(sb: Sandbox, cfg: unknown): string {
  const text = `${JSON.stringify(cfg)}\n`
  mkdirSync(dir(sb), { recursive: true })
  writeFileSync(DESKTOP_JSON(sb), text)
  return text
}
const repoint = (sb: Sandbox, ...more: string[]) => run(sb, ['--no-app', '--repoint', '--yes', ...more], mac)

describe('root install.sh --no-app --repoint: the Talos mod in desktop.json', () => {
  it(
    'the path to another clone is moved to this one, everything else is kept, a second run changes nothing; not in a dry run, without the flag or under a running app',
    () => {
      const sb = agent()
      const mine = ['--model', 'opus', '--plugin-dir', '/home/alex/my-plugin']
      const cfg = { v: 1, agent_dir: '~/talos-agent', args: [...mine, '--plugin-dir', OLD, ...CH], env: { FOO: 'bar' } }
      const text = put(sb, cfg)
      expect(run(sb, ['--no-app', '--yes'], mac).code).toBe(0)
      expect(repoint(sb, '--dry-run').out).toMatch(/would: .*desktop\.json/)
      // a running Talos would write the old file back: the change to make by hand names both paths
      writeFileSync(flag(sb, 'app-running'), '')
      const running = repoint(sb)
      expect(running.code, running.out).toBe(0)
      for (const w of ['Talos is running', OLD, MOD]) expect(running.out).toContain(w)
      expect(read(sb)).toBe(text)
      expect(backups(sb)).toEqual([])
      rmSync(flag(sb, 'app-running'))
      const r = repoint(sb)
      expect(r.code, r.out).toBe(0)
      expect(JSON.parse(read(sb))).toEqual({ ...cfg, args: [...mine, '--plugin-dir', MOD, ...CH] })
      expect(readFileSync(join(dir(sb), backups(sb)[0] as string), 'utf8')).toBe(text)
      expect(calls(sb).filter((c) => /build-app|app-install/.test(c))).toEqual([])
      const again = repoint(sb)
      expect(again.code, again.out).toBe(0)
      expect(backups(sb)).toHaveLength(1)
    },
    scaled(180_000),
  )

  it(
    "only that path: the one-argument form is moved too; no file, a file with no Talos mod, and another agent's file are left as they are",
    () => {
      const sb = agent()
      const none = repoint(sb)
      expect(none.code, none.out).toBe(0)
      expect(existsSync(DESKTOP_JSON(sb))).toBe(false)
      expect(none.out).not.toContain('desktop.json')
      const plain = put(sb, { v: 1, args: ['--model', 'opus'] })
      expect(repoint(sb).out).not.toContain('In Talos > Settings')
      expect(read(sb)).toBe(plain)
      const other = put(sb, { v: 1, agent_dir: '/home/alex/other-agent', args: ['--plugin-dir', OLD, ...CH] })
      expect(repoint(sb).out).toContain('/home/alex/other-agent')
      expect(read(sb)).toBe(other)
      put(sb, { v: 1, agent_dir: '~/talos-agent', args: [`--plugin-dir=${OLD}`, ...CH] })
      expect(repoint(sb).code).toBe(0)
      expect(JSON.parse(read(sb)).args).toEqual([`--plugin-dir=${MOD}`, ...CH])
    },
    scaled(180_000),
  )
})
