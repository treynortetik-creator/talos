// Earlier sign-ins in Claude Code's config backups (the account question's two accounts must both be among them), and the worker's own check.
import { afterEach, describe, expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { knownClaudeAccount } from '../src/claude-dir.ts'
import { offerTargetOf } from '../src/worker-lifecycle/worker-offer-target.ts'
import type { WorkerRuntime } from '../src/worker-lifecycle/worker-types.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** A config folder under a temp home whose backups hold the given files (name -> text). */
function home(backups: Record<string, string>, configDir?: string) {
  const h = mkdtempSync(join(tmpdir(), 'talos-known-acct-'))
  dirs.push(h)
  const dir = configDir ?? join(h, '.claude')
  mkdirSync(join(dir, 'backups'), { recursive: true })
  for (const [n, t] of Object.entries(backups)) writeFileSync(join(dir, 'backups', n), t)
  return { h, dir }
}
const signIn = (email: string) => JSON.stringify({ oauthAccount: { emailAddress: email } })

describe('knownClaudeAccount', () => {
  it('finds an earlier sign-in in the backups, whatever the case', () => {
    const { h } = home({ '.claude.json.backup.1': signIn('old@example.com') })
    expect(knownClaudeAccount('OLD@example.com', { HOME: h })).toBe(true)
  })
  it('an account not in any backup is not known', () => {
    const { h } = home({ '.claude.json.backup.1': signIn('old@example.com') })
    expect(knownClaudeAccount('other@example.com', { HOME: h })).toBe(false)
  })
  it('a file that is not a backup, or one that is not JSON, counts for nothing', () => {
    const { h } = home({ '.claude.json': signIn('a@example.com'), '.claude.json.backup.2': 'not json' })
    expect(knownClaudeAccount('a@example.com', { HOME: h })).toBe(false)
  })
  it('follows CLAUDE_CONFIG_DIR', () => {
    const h = mkdtempSync(join(tmpdir(), 'talos-known-acct-'))
    dirs.push(h)
    const { dir } = home({ '.claude.json.backup.1': signIn('a@example.com') }, join(h, 'cfg'))
    expect(knownClaudeAccount('a@example.com', { HOME: h })).toBe(false)
    expect(knownClaudeAccount('a@example.com', { HOME: h, CLAUDE_CONFIG_DIR: dir })).toBe(true)
  })
  it('reads only regular backup files of a sane size: a link, a FIFO or a huge file counts for nothing and never blocks (review R1-1)', () => {
    const { h, dir } = home({ 'elsewhere.json': signIn('a@example.com') })
    const b = join(dir, 'backups')
    symlinkSync(join(b, 'elsewhere.json'), join(b, '.claude.json.backup.1'))
    execFileSync('mkfifo', [join(b, '.claude.json.backup.2')])
    writeFileSync(join(b, '.claude.json.backup.3'), signIn('big@example.com') + ' '.repeat(9 * 1024 * 1024))
    expect(knownClaudeAccount('a@example.com', { HOME: h })).toBe(false)
    expect(knownClaudeAccount('big@example.com', { HOME: h })).toBe(false)
  })
  it('no home, a relative home, no backups folder or a malformed email: not known', () => {
    const { h } = home({ '.claude.json.backup.1': signIn('a@example.com') })
    expect(knownClaudeAccount('a@example.com', {})).toBe(false)
    expect(knownClaudeAccount('a@example.com', { HOME: 'rel' })).toBe(false)
    expect(knownClaudeAccount('a@example.com', { HOME: join(h, 'nowhere') })).toBe(false)
    expect(knownClaudeAccount('a b', { HOME: h })).toBe(false)
  })
})

describe("the worker offer target knows accounts by the worker's own login environment", () => {
  const target = (baseEnv: Record<string, string> | null) =>
    offerTargetOf({ id: 't', offer: {}, entry: {}, baseEnv } as unknown as WorkerRuntime, () => {})
  it('uses the worker baseEnv; a worker with none knows no account', () => {
    const { h } = home({ '.claude.json.backup.1': signIn('a@example.com') })
    expect(target({ HOME: h }).knownAccount?.('a@example.com')).toBe(true)
    expect(target({ HOME: h }).knownAccount?.('b@example.com')).toBe(false)
    expect(target(null).knownAccount?.('a@example.com')).toBe(false)
  })
})
