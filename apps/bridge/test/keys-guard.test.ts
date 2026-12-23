// The saved keys and the guards (guards/keys-guard.ts, #2464). A key is used from a shell, so nothing may stop `cat` of a key file; the
// tools Read and Grep are refused for the keys folder by name, with the usage line; the folder is write-protected like the other
// Talos files; and it is NOT in the read list (so no `Read(...)` deny rule and no sandbox read block).
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runInstallGuards } from '../src/guards/install.ts'
import { KEYS_READ_REFUSAL } from '../src/guards/keys-guard.ts'
import { OS_SANDBOX_DENY_READ, OS_SANDBOX_DENY_WRITE } from '../src/guards/os-sandbox.ts'
import { buildGuardConfig, denyRules, guardDecision, HOME_NEVER, HOME_WRITE_DENIED } from '../src/guards/rules.ts'

const root = realpathSync(mkdtempSync('/tmp/kg'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const userHome = join(root, 'user')
const home = join(userHome, '.config', 'talos')
const checkout = join(root, 'checkout')
mkdirSync(join(checkout, 'docs'), { recursive: true })
writeFileSync(join(checkout, 'docs', 'protected-paths.txt'), 'apps/bridge/src/keys.ts\n')
mkdirSync(join(home, 'keys', 'main'), { recursive: true })
const cfg = buildGuardConfig({ home, checkout, claudeHome: join(root, 'claude'), userHome })
const file = join(home, 'keys', 'main', 'WEATHER_API_KEY')
writeFileSync(file, 'fake-test-value-0000', { mode: 0o600 })
const call = (tool_name: string, tool_input: Record<string, unknown>, cwd?: string) =>
  guardDecision({ tool_name, tool_input, ...(cwd ? { cwd } : {}) }, cfg)

describe('the tools Read and Grep', () => {
  test('Read of a key file, the folder of an agent, or a spelling through ~ and ../ is refused with the usage line', () => {
    for (const p of [
      file,
      join(home, 'keys', 'index.json'),
      join(home, 'keys', 'main', '..', 'main', 'X'),
      '~/.config/talos/keys/main/X',
    ])
      expect(call('Read', { file_path: p }), p).toEqual({ deny: KEYS_READ_REFUSAL })
    expect(KEYS_READ_REFUSAL).toContain('NAME="$(cat \'<the key file>\')" your-command')
  })

  test('Grep rooted at the keys folder, at the Talos home above it, or with no path inside it is refused', () => {
    for (const path of [join(home, 'keys'), join(home, 'keys', 'main'), home])
      expect(call('Grep', { pattern: 'a', path }), path).toBeDefined()
    expect(call('Grep', { pattern: 'a' }, join(home, 'keys'))).toBeDefined()
  })

  test('Grep rooted above the keys folder is refused from ~/.config down, by any spelling, a relative path included; the home folder and work folders are not', () => {
    for (const path of [
      join(userHome, '.config'),
      join(userHome, '.config', 'talos'),
      '~/.config',
      '~/.config/talos',
      join(home, '..', 'talos'),
      '../..', // from the keys folder's own agent folder
    ])
      expect(call('Grep', { pattern: 'a', path }, join(home, 'keys', 'main')), path).toEqual({
        deny: KEYS_READ_REFUSAL,
      })
    expect(call('Grep', { pattern: 'a', path: '..' }, join(home, 'keys', 'main'))).toBeDefined()
    // what a search of the home folder or of an agent's own work folder must keep doing
    mkdirSync(join(userHome, 'work', 'agent'), { recursive: true })
    for (const path of [userHome, '~', join(userHome, 'work'), join(userHome, 'work', 'agent'), checkout])
      expect(call('Grep', { pattern: 'a', path }, join(userHome, 'work', 'agent')), path).toBeUndefined()
    expect(call('Grep', { pattern: 'a' }, join(userHome, 'work', 'agent'))).toBeUndefined()
  })

  test('a link to a key file is followed, so it is refused too', () => {
    const link = join(root, 'innocent.txt')
    symlinkSync(file, link)
    expect(call('Read', { file_path: link })).toBeDefined()
  })

  test('other files stay readable: the rest of the home, the checkout, a folder called keys elsewhere, and Glob', () => {
    for (const p of [
      join(home, 'config.json'),
      join(checkout, 'docs', 'protected-paths.txt'),
      join(root, 'keys', 'x'),
      join(home, 'keysmith'),
    ])
      expect(call('Read', { file_path: p }), p).toBeUndefined()
    expect(call('Grep', { pattern: 'a', path: checkout })).toBeUndefined()
    expect(call('Glob', { pattern: '*', path: join(home, 'keys') })).toBeUndefined()
  })
})

describe('a shell uses the key', () => {
  const use = `WEATHER_API_KEY="$(cat '${file}')" some-command`
  test('the usage line is not refused (lock off: the guard)', () => {
    expect(call('Bash', { command: use })).toBeUndefined()
    expect(call('Bash', { command: `cat '${file}'` })).toBeUndefined()
  })
  test('a shell write into the keys folder is refused by the guard, with the lock off: redirect, tee, cp, mv, rm, a dd of=', () => {
    const other = join(home, 'keys', 'main', 'OTHER_KEY')
    for (const cmd of [
      `echo x > '${other}'`,
      `echo x | tee '${other}'`,
      `cp /tmp/x '${other}'`,
      `mv /tmp/x '${file}'`,
      `rm '${file}'`,
      `dd if=/tmp/x of='${file}'`,
    ])
      expect(call('Bash', { command: cmd }), cmd).toBeDefined()
    // and the usage line, a plain read, still goes
    expect(call('Bash', { command: use })).toBeUndefined()
  })
  test('the usage line with an interpreter, a redirect or a pipe is not refused; a real write into keys/ still is', () => {
    const key = `K="$(cat '${file}')"`
    for (const cmd of [
      `${key} python3 brief.py`,
      `${key} node fetch.mjs`,
      `${key} bun run x.ts`,
      `${key} ruby x.rb`,
      `${key} curl -s https://example.com/a > /tmp/out.json`,
      `${key} curl -s https://example.com/a | tee /tmp/o`,
      `${key} curl -s https://example.com/a | python3 -m json.tool`,
    ])
      expect(call('Bash', { command: cmd }), cmd).toBeUndefined()
    const other = join(home, 'keys', 'main', 'OTHER_KEY')
    for (const cmd of [
      `echo x > '${other}'`,
      `echo x | tee '${other}'`,
      `cp /tmp/x '${other}'`,
      `mv /tmp/x '${file}'`,
      `rm '${file}'`,
      `rm -rf '${join(home, 'keys')}'`,
      `dd if=/tmp/x of='${file}'`,
      `ln -sf /tmp/x '${other}'`,
      `sed -i 's/a/b/' '${file}'`,
      `cd '${home}' && rm -rf keys`,
    ])
      expect(call('Bash', { command: cmd }), cmd).toBeDefined()
  })
  test('with the extra lock on, keys is in no read list: no Read rule, no sandbox read block, not in HOME_NEVER', () => {
    expect(HOME_NEVER as readonly string[]).not.toContain('keys')
    expect(OS_SANDBOX_DENY_READ).not.toContain('keys')
    expect(denyRules(cfg).filter((r) => r.startsWith('Read(') && r.includes('/keys'))).toEqual([])
  })
})

describe('writing', () => {
  test('keys is write-protected in the guard list and the sandbox write list; a Write or an Edit into it is refused (a shell write is left to the sandbox)', () => {
    expect(HOME_WRITE_DENIED as readonly string[]).toContain('keys')
    expect(OS_SANDBOX_DENY_WRITE).toContain('keys')
    expect(call('Write', { file_path: file })).toBeDefined()
    expect(call('Edit', { file_path: join(home, 'keys', 'index.json') })).toBeDefined()
    expect(denyRules(cfg)).toContain(`Edit(/${join(home, 'keys')}/**)`)
  })
})

describe('the hook is installed for the two tools', () => {
  test('install registers Read and Grep beside Bash and the write tools', () => {
    const claudeHome = join(root, 'claude2')
    mkdirSync(claudeHome, { recursive: true })
    runInstallGuards({ home, checkout, claudeHome, userHome }, [], { out: () => {}, err: () => {} })
    const settings = JSON.parse(readFileSync(join(home, 'guards', 'settings.json'), 'utf8'))
    expect(settings.hooks.PreToolUse[0].matcher.split('|').sort()).toEqual([
      'Bash',
      'Edit',
      'Grep',
      'MultiEdit',
      'NotebookEdit',
      'Read',
      'Write',
    ])
  })
})
