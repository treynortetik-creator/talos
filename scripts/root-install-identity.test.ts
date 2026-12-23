// The root ./install.sh and the Mac app's signing identity: the build refuses to run without one, so step 1 (and the dry run) says so
// before anything is changed. The desktop scripts are stubs, but the identity question goes to the real build-app.sh, with a stub
// `security` and a stub swift, so these tests hold the rule the build really applies. Harness: root-install-harness.ts.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { calls, mac, REPO, run, type Sandbox, sandbox, snapshot } from './root-install-harness.ts'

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

/** A Mac whose keychain holds `list`, with build-app.sh the real one up to its `swift build` (the harness's stub swift builds nothing). */
function fakeMac(list: keyof typeof LIST): Sandbox {
  const sb = sandbox()
  const script = (path: string, body: string) => {
    writeFileSync(path, `#!/bin/sh\n${body}\n`)
    chmodSync(path, 0o755)
  }
  script(join(sb.bin, 'security'), LIST[list])
  script(
    join(sb.desktop, 'build-app.sh'),
    `bash "${join(REPO, 'apps/desktop/scripts/build-app.sh')}" "$@"; rc=$?
case "$1" in --check-identity) exit $rc ;; esac
echo "build-app.sh $*" >> "${sb.log}"; [ $rc = 65 ] && exit 65; exit 0`,
  )
  return sb
}
const built = (sb: Sandbox) => calls(sb).filter((c) => /^(build-app|app-install|swift|pnpm install)/.test(c))

describe('root install.sh: the signing identity is asked for at the start', () => {
  it.each([
    ['--yes', 'none'],
    ['--dry-run', 'none'],
    ['--yes', 'other'],
  ] as const)(
    '%s with no Talos identity (keychain: %s): exit 3 in step 1, both ways on, nothing changed',
    (arg, list) => {
      const sb = fakeMac(list)
      const before = snapshot(sb.home)
      const r = run(sb, [arg], mac)
      expect(r.code, r.out).toBe(3)
      expect(r.out).not.toContain('2/7')
      expect(r.stderr).toContain('Nothing was changed')
      const line = r.stderr.split('\n').find((l) => l.startsWith('  - A signing identity for the Mac app'))
      expect(line, r.stderr).toContain('make-signing-identity.sh')
      // the ad hoc way is named with what it costs, never taken by itself
      expect(line).toContain('TALOS_SIGN_ID=- ./install.sh')
      expect(line).toContain('forgets')
      expect(line).toContain('--no-app')
      expect(existsSync(sb.agent)).toBe(false)
      expect(snapshot(sb.home)).toEqual(before)
      expect(built(sb)).toEqual([])
    },
  )

  it('it is listed together with the other missing things, in one run', () => {
    const sb = fakeMac('none')
    writeFileSync(join(sb.bin, 'claude'), '#!/bin/sh\necho "2.0.1 (Claude Code)"\n')
    const r = run(sb, ['--dry-run'], mac)
    expect(r.code, r.out).toBe(3)
    expect(r.stderr.split('\n').filter((l) => l.startsWith('  - '))).toHaveLength(2)
  })

  it('TALOS_REQUIRE_SIGN_ID with no TALOS_SIGN_ID, which the build refuses too, is said as that', () => {
    const r = run(fakeMac('talos'), ['--dry-run'], { ...mac, TALOS_REQUIRE_SIGN_ID: '1' })
    expect(r.code, r.out).toBe(3)
    expect(r.stderr).toContain('TALOS_REQUIRE_SIGN_ID is set')
    expect(r.stderr).not.toContain('make-signing-identity.sh')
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
  ] as const)('TALOS_SIGN_ID names %s: exit 3 in step 1 with its own advice, nothing changed', (_, list, id) => {
    const sb = fakeMac(list)
    const before = snapshot(sb.home)
    const r = run(sb, ['--yes'], { ...mac, TALOS_SIGN_ID: id })
    expect(r.code, r.out).toBe(3)
    expect(r.out).not.toContain('found signing identity')
    const line = r.stderr.split('\n').find((l) => l.startsWith('  - A signing identity for the Mac app'))
    expect(line, r.stderr).toContain(`TALOS_SIGN_ID names an identity that is not on this Mac: ${id}`)
    expect(line).toContain('Correct TALOS_SIGN_ID')
    expect(line).toContain('unset it')
    expect(line).not.toContain('TALOS_REQUIRE_SIGN_ID')
    expect(snapshot(sb.home)).toEqual(before)
    expect(built(sb)).toEqual([])
  })

  it.each([
    ['part of two names', 'dev', { TALOS_SIGN_ID: 'Alex Example' }],
    ['one name two certificates have', 'renewed', { TALOS_SIGN_ID: DEV }],
    ['the local identity, made twice', 'talosRenewed', {}],
  ] as const)('%s: codesign would sign with neither, so step 1 stops and asks for a SHA-1', (_, list, env) => {
    const sb = fakeMac(list)
    const r = run(sb, ['--dry-run'], { ...mac, ...env })
    expect(r.code, r.out).toBe(3)
    expect(r.stderr).toContain('more than one identity')
    expect(r.stderr).toContain('SHA-1')
    expect(built(sb)).toEqual([])
  })

  it('with TALOS_REQUIRE_SIGN_ID set, unsetting TALOS_SIGN_ID alone would stop too, so the advice names both', () => {
    const r = run(fakeMac('dev'), ['--dry-run'], { ...mac, TALOS_SIGN_ID: 'Typo', TALOS_REQUIRE_SIGN_ID: '1' })
    expect(r.code, r.out).toBe(3)
    expect(r.stderr).toContain('unset it and TALOS_REQUIRE_SIGN_ID')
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
  ] as const)('TALOS_SIGN_ID is %s that is there: found, and the dry run goes to its end', (_, list, id) => {
    const r = run(fakeMac(list), ['--dry-run'], { ...mac, TALOS_SIGN_ID: id })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain(`found signing identity: ${id}`)
  })

  it('the identity is there: step 1 names it and the dry run goes to its end', () => {
    const r = run(fakeMac('talos'), ['--dry-run'], mac)
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain(`found signing identity: ${NAME}`)
  })

  it(
    'TALOS_SIGN_ID=- (ad hoc, asked for) installs to the end, and step 1 says what it costs',
    () => {
      const sb = fakeMac('none')
      const r = run(sb, ['--yes'], { ...mac, TALOS_SIGN_ID: '-' })
      expect(r.code, r.out).toBe(0)
      expect(r.stdout.split('2/7')[0]).toContain('forgets')
      expect(built(sb)).toContain('build-app.sh --release')
    },
    scaled(120_000),
  )

  it('nothing to build, nothing to ask: --no-app, and an app that is already installed', () => {
    const noApp = run(fakeMac('none'), ['--dry-run', '--no-app'], mac)
    expect(noApp.code, noApp.out).toBe(0)
    expect(noApp.out).not.toContain('signing identity')
    const sb = fakeMac('none')
    mkdirSync(join(sb.home, 'Applications', 'Talos.app'), { recursive: true })
    const have = run(sb, ['--dry-run'], mac)
    expect(have.code, have.out).toBe(0)
    expect(have.out).not.toContain('signing identity')
  })

  it(
    'a kit 1.x folder still gets its plan (exit 10): the carry builds no app, so the identity is a note there',
    () => {
      const sb = fakeMac('none')
      for (const d of ['memory', 'hooks', 'scripts', '.claude']) mkdirSync(join(sb.agent, d), { recursive: true })
      writeFileSync(join(sb.agent, 'CLAUDE.md'), '# mine\n')
      writeFileSync(join(sb.agent, '.claude', 'settings.json'), '{}\n')
      // a file only the kit ships: without one this is the owner's own Claude Code folder
      writeFileSync(join(sb.agent, 'SETUP-INTERVIEW.md'), 'x\n')
      const r = run(sb, ['--yes'], mac)
      expect(r.out).toContain('note: A signing identity for the Mac app')
      expect(r.out).toContain('2b/7')
      expect(r.code, r.out).toBe(10)
      expect(readFileSync(join(sb.agent, 'CLAUDE.md'), 'utf8')).toBe('# mine\n')
    },
    scaled(120_000),
  )
})
