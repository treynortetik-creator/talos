// The root ./install.sh --no-app --repoint and desktop.json: a file copied from another Mac names that Mac's clone, so the path to
// the Talos mod is moved to this clone even when no app is built. Harness: root-install-harness.ts.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { calls, DESKTOP_JSON, firstInstall, flag, MOD, mac, run, type Sandbox } from './root-install-harness.ts'

const OLD = '/home/alex/old-mac/talos/plugins/talos-app-mod'
const CH = ['--dangerously-load-development-channels', 'server:talos-app']
const dir = (sb: Sandbox) => join(sb.home, 'Library', 'Application Support', 'Talos')
const backups = (sb: Sandbox) => readdirSync(dir(sb)).filter((n) => n.includes('.bak'))
const read = (sb: Sandbox) => readFileSync(DESKTOP_JSON(sb), 'utf8')

/** An agent installed with --no-app, then a desktop.json with this text. */
function withFile(cfg: unknown): { sb: Sandbox; text: string } {
  const { sb, first } = firstInstall(['--no-app', '--yes'], mac)
  expect(first.code, first.out).toBe(0)
  const text = typeof cfg === 'string' ? cfg : `${JSON.stringify(cfg)}\n`
  mkdirSync(dir(sb), { recursive: true })
  writeFileSync(DESKTOP_JSON(sb), text)
  return { sb, text }
}
const repoint = (sb: Sandbox, ...more: string[]) => run(sb, ['--no-app', '--repoint', '--yes', ...more], mac)

describe('root install.sh --no-app --repoint: the Talos mod in desktop.json', () => {
  it.each([
    ['two arguments', ['--plugin-dir', OLD], ['--plugin-dir', MOD]],
    ['one argument with =', [`--plugin-dir=${OLD}`], [`--plugin-dir=${MOD}`]],
  ])(
    'the path to another clone is moved to this one (%s), everything else is kept, a second run changes nothing',
    (_, had, want) => {
      const mine = ['--model', 'opus', '--plugin-dir', '/home/alex/my-plugin']
      const cfg = { v: 1, agent_dir: '~/talos-agent', args: [...mine, ...had, ...CH], env: { FOO: 'bar' } }
      const { sb, text } = withFile(cfg)
      const r = repoint(sb)
      expect(r.code, r.out).toBe(0)
      expect(JSON.parse(read(sb))).toEqual({ ...cfg, args: [...mine, ...want, ...CH] })
      expect(backups(sb)).toHaveLength(1)
      expect(readFileSync(join(dir(sb), backups(sb)[0] as string), 'utf8')).toBe(text)
      expect(calls(sb).filter((c) => /build-app|app-install/.test(c))).toEqual([])
      const again = repoint(sb)
      expect(again.code, again.out).toBe(0)
      expect(backups(sb)).toHaveLength(1)
    },
    120_000,
  )

  it(
    'only that path: a file with no Talos mod, and one with no agent folder, get nothing added',
    () => {
      const { sb, text } = withFile({ v: 1, args: ['--model', 'opus'] })
      const r = repoint(sb)
      expect(r.code, r.out).toBe(0)
      expect(read(sb)).toBe(text)
      expect(r.out).not.toContain('In Talos > Settings')
    },
    scaled(120_000),
  )

  it(
    'without --repoint, and in a dry run, the file is left alone; the dry run says what it would do',
    () => {
      const { sb, text } = withFile({ v: 1, agent_dir: '~/talos-agent', args: ['--plugin-dir', OLD, ...CH] })
      expect(run(sb, ['--no-app', '--yes'], mac).code).toBe(0)
      expect(read(sb)).toBe(text)
      const dry = repoint(sb, '--dry-run')
      expect(dry.code, dry.out).toBe(0)
      expect(dry.out).toMatch(/would: .*desktop\.json/)
      expect(read(sb)).toBe(text)
    },
    scaled(120_000),
  )

  it(
    'a running Talos would write the old file back: nothing is written, and the change to make by hand names both paths',
    () => {
      const { sb, text } = withFile({ v: 1, agent_dir: '~/talos-agent', args: ['--plugin-dir', OLD, ...CH] })
      writeFileSync(flag(sb, 'app-running'), '')
      const r = repoint(sb)
      expect(r.code, r.out).toBe(0)
      expect(read(sb)).toBe(text)
      expect(r.out).toContain('Talos is running')
      expect(r.out).toContain(OLD)
      expect(r.out).toContain(MOD)
    },
    scaled(120_000),
  )

  it(
    "another agent's file is left alone and named; no file at all is not made",
    () => {
      const { sb, text } = withFile({ v: 1, agent_dir: '/home/alex/other-agent', args: ['--plugin-dir', OLD, ...CH] })
      const r = repoint(sb)
      expect(r.code, r.out).toBe(0)
      expect(read(sb)).toBe(text)
      expect(r.out).toContain('/home/alex/other-agent')
      const { sb: bare } = firstInstall(['--no-app', '--yes'], { ...mac, TALOS_TEST_CASE: 'bare' })
      const b = repoint(bare)
      expect(b.code, b.out).toBe(0)
      expect(existsSync(DESKTOP_JSON(bare))).toBe(false)
      expect(b.out).not.toContain('desktop.json')
    },
    scaled(120_000),
  )
})
