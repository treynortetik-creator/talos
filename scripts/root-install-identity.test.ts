// Probe the real build script with two certificates sharing one name.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { piece, REPO } from './root-install-harness.ts'

const SHA = 'ABCDEF0123456789ABCDEF0123456789ABCDEF01'
const DEV = 'Developer ID Application: Alex Example (ABCDE12345)'
const item = (n: number, sha: string, name: string) => `echo '  ${n}) ${sha} "${name}"'`
const LIST = {
  other: 'echo "  1) 1111111111111111111111111111111111111111 \\"Somebody Else\\""',
  renewed: [item(1, SHA, DEV), item(2, '4'.repeat(40), DEV)].join('\n'),
}

/** What step 1 says on a Mac whose keychain holds `list`. */
function ask(list: keyof typeof LIST, env: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'talos-identity-'))
  const bin = join(home, 'bin')
  const agent = join(home, 'talos-agent')
  mkdirSync(bin)
  writeFileSync(join(bin, 'security'), `#!/bin/sh\n${LIST[list]}\n`, { mode: 0o755 })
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
  it("somebody else's identity is none", () => {
    expect(ask('other')).toMatch(/^PROBLEM A signing identity for the Mac app: none on this Mac/)
  })

  it('requires a unique certificate when two share the same name', () => {
    expect(ask('renewed', { TALOS_SIGN_ID: DEV })).toMatch(/^PROBLEM /)
    expect(ask('renewed', { TALOS_SIGN_ID: SHA })).toContain(`found signing identity: ${SHA}`)
  })
})
