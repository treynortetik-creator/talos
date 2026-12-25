// The root ./install.sh and the Mac app's signing identity: the build refuses to run without one, so step 1 (and the dry run) says so
// before anything is changed. The question (check_app_identity in install-app-prereqs.sh) goes to the real build-app.sh, with a stub
// `security`, so these tests hold the rule the build really applies; one whole run shows it stops the install.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { calls, mac, piece, REPO, run, sandbox, snapshot } from './root-install-harness.ts'

const NAME = 'Talos Local Signing'
const SHA = 'ABCDEF0123456789ABCDEF0123456789ABCDEF01'
const DEV = 'Developer ID Application: Alex Example (ABCDE12345)'
const item = (n: number, sha: string, name: string) => `echo '  ${n}) ${sha} "${name}"'`
const LIST = {
  none: 'echo "     0 valid identities found"',
  other: 'echo "  1) 1111111111111111111111111111111111111111 \\"Somebody Else\\""',
  talos: `echo "  1) 2222222222222222222222222222222222222222 \\"${NAME}\\""`,
  dev: [item(1, SHA, DEV), item(2, '3'.repeat(40), 'Apple Development: Alex Example (FGHIJ67890)')].join('\n'),
  // one certificate in two keychains is listed twice: still one identity
  devTwice: [item(1, SHA, DEV), item(2, SHA, DEV)].join('\n'),
  // a renewed certificate has the old one's name: codesign calls that ambiguous and signs nothing
  renewed: [item(1, SHA, DEV), item(2, '4'.repeat(40), DEV)].join('\n'),
  talosRenewed: [item(1, SHA, NAME), item(2, '4'.repeat(40), NAME)].join('\n'),
  // one name is the start of the other: codesign prefers the exact one
  nested: [item(1, '5'.repeat(40), `${DEV} old`), item(2, SHA, DEV)].join('\n'),
}

/** What step 1 says on a Mac whose keychain holds `list`. */
function ask(
  list: keyof typeof LIST,
  env: Record<string, string> = {},
  before?: (home: string, agent: string) => void,
) {
  const home = mkdtempSync(join(tmpdir(), 'talos-identity-'))
  const bin = join(home, 'bin')
  const agent = join(home, 'talos-agent')
  mkdirSync(bin)
  writeFileSync(join(bin, 'security'), `#!/bin/sh\n${LIST[list]}\n`, { mode: 0o755 })
  before?.(home, agent)
  const r = piece(
    'install-app-prereqs.sh',
    `. "${REPO}/scripts/install-old-kit.sh"; check_app_identity`,
    { HOME: home, AGENT_DIR: agent, DESKTOP: join(REPO, 'apps/desktop/scripts'), TALOS_INSTALL_OS: 'Darwin', ...env },
    { path: `${bin}:${process.env.PATH}` },
  )
  expect(r.code, r.out).toBe(0)
  return r.out
}

describe('root install.sh: the signing identity is asked for at the start', () => {
  it('none: the dry run and the real one stop in step 1 beside the other missing things, both ways on named, nothing changed', () => {
    const sb = sandbox()
    const script = (path: string, body: string) => writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
    script(join(sb.bin, 'security'), LIST.none)
    script(join(sb.desktop, 'build-app.sh'), `exec bash "${join(REPO, 'apps/desktop/scripts/build-app.sh')}" "$@"`)
    script(join(sb.bin, 'claude'), 'echo "2.0.1 (Claude Code)"')
    const before = snapshot(sb.home)
    for (const arg of ['--yes', '--dry-run']) {
      const r = run(sb, [arg], mac)
      expect(r.code, r.out).toBe(3)
      expect(r.out).not.toContain('2/7')
      expect(r.stderr).toContain('Nothing was changed')
      const listed = r.stderr.split('\n').filter((l) => l.startsWith('  - '))
      expect(listed, r.stderr).toHaveLength(2)
      const line = listed.find((l) => l.startsWith('  - A signing identity for the Mac app'))
      expect(line).toContain('make-signing-identity.sh')
      // the ad hoc way is named with what it costs, never taken by itself
      for (const w of ['TALOS_SIGN_ID=- ./install.sh', 'forgets', '--no-app']) expect(line).toContain(w)
    }
    expect(snapshot(sb.home)).toEqual(before)
    expect(calls(sb).filter((c) => /^(build-app|app-install|swift|pnpm install)/.test(c))).toEqual([])
  })

  it("somebody else's identity is none", () => {
    expect(ask('other')).toMatch(/^PROBLEM A signing identity for the Mac app: none on this Mac/)
  })

  it('TALOS_REQUIRE_SIGN_ID, which the build refuses too, is said as that, and named beside a wrong TALOS_SIGN_ID', () => {
    const alone = ask('talos', { TALOS_REQUIRE_SIGN_ID: '1' })
    expect(alone).toMatch(/^PROBLEM .*TALOS_REQUIRE_SIGN_ID is set/)
    expect(alone).not.toContain('make-signing-identity.sh')
    expect(ask('dev', { TALOS_SIGN_ID: 'Typo', TALOS_REQUIRE_SIGN_ID: '1' })).toContain(
      'unset it and TALOS_REQUIRE_SIGN_ID',
    )
  })

  it.each([
    ['a name no keychain has', 'dev', 'Developer ID Application: Typo'],
    ['a name on a Mac with no identity at all', 'none', DEV],
    ['another case, which codesign tells apart', 'dev', DEV.toLowerCase()],
    ['more than the name', 'dev', `${DEV} `],
    ['a pattern, which is no name', 'dev', 'Developer*'],
    ['a regular expression, which is no name', 'dev', 'Developer.ID'],
    ['text of the listing that is in no name', 'none', 'valid identities found'],
    ['the quotes around a name', 'dev', `"${DEV}"`],
    ['a SHA-1 that is not there', 'dev', '9'.repeat(40)],
    ['part of a SHA-1', 'dev', SHA.slice(0, 39)],
    ['a backslash', 'dev', 'Developer\\x20ID'],
    ['the words of another refusal', 'dev', 'no signing identity on this Mac'],
  ] as const)('TALOS_SIGN_ID names %s: a problem with its own advice', (_, list, id) => {
    const out = ask(list, { TALOS_SIGN_ID: id })
    expect(out).toMatch(/^PROBLEM A signing identity for the Mac app: /)
    expect(out).toContain(`TALOS_SIGN_ID names an identity that is not on this Mac: ${id}`)
    expect(out).toContain('Correct TALOS_SIGN_ID, or unset it')
    expect(out).not.toContain('TALOS_REQUIRE_SIGN_ID')
  })

  it.each([
    ['part of two names', 'dev', { TALOS_SIGN_ID: 'Alex Example' }],
    ['one name two certificates have', 'renewed', { TALOS_SIGN_ID: DEV }],
    ['the local identity, made twice', 'talosRenewed', {}],
  ] as const)('%s: codesign would sign with neither, so it stops and asks for a SHA-1', (_, list, env) => {
    expect(ask(list, env)).toMatch(/^PROBLEM .*more than one identity.*SHA-1/)
  })

  it.each([
    ['a whole name', 'dev', DEV],
    ['part of one name', 'dev', 'Developer ID'],
    ['the team id in a name', 'dev', '(ABCDE12345)'],
    ['a SHA-1', 'dev', SHA],
    ['a SHA-1 in small letters', 'dev', SHA.toLowerCase()],
    ['a SHA-1 where two certificates share the name', 'renewed', SHA],
    ['a name listed twice for one certificate', 'devTwice', DEV],
    ['a whole name that another name starts with', 'nested', DEV],
  ] as const)('TALOS_SIGN_ID is %s that is there: found', (_, list, id) => {
    expect(ask(list, { TALOS_SIGN_ID: id }).trim()).toBe(`found signing identity: ${id}`)
  })

  it('no TALOS_SIGN_ID: the Talos identity is found, and an ad hoc app is taken only when asked for, with what it costs', () => {
    expect(ask('talos').trim()).toBe(`found signing identity: ${NAME}`)
    expect(ask('none', { TALOS_SIGN_ID: '-' })).toMatch(/^ +signing identity: ad hoc.*forgets/)
  })

  it('an app that is already installed asks nothing; a kit 1.x folder, whose carry builds no app, gets a note', () => {
    const app = (home: string) => mkdirSync(join(home, 'Applications', 'Talos.app'), { recursive: true })
    expect(ask('none', {}, app)).toBe('')
    const old = (_home: string, agent: string) => {
      for (const d of ['memory', 'hooks', 'scripts']) mkdirSync(join(agent, d), { recursive: true })
      for (const f of ['CLAUDE.md', 'SETUP-INTERVIEW.md']) writeFileSync(join(agent, f), 'x\n')
    }
    expect(ask('none', {}, old)).toMatch(/^ +note: A signing identity for the Mac app/)
  })
})
