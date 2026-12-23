// gate-reads: .github/workflows/silent-ci.yml
// scripts/silent-ci.ts: the silent-failure sweep's rules on fixed data, and its command line against a gh that cannot be read.
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'

test('the command line: a gh that cannot be read is a finding, not a quiet run (--dry-run posts nothing)', () => {
  const bin = mkdtempSync(join(tmpdir(), 'silent-ci-gh-'))
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\necho "HTTP 502: bad gateway" >&2\nexit 1\n')
  chmodSync(join(bin, 'gh'), 0o755)
  const out = execFileSync('bun', [join(import.meta.dirname, 'silent-ci.ts'), '--dry-run'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      LEAD_INBOX_REPO: 'example/repo',
      SILENT_CI_RETRY_S: '0',
    },
  })
  expect(out).toMatch(
    /^silent-sweep-unreadable-\d{8}: The silent-failure sweep could not read the workflow runs .*main's commit statuses .*the production deploys/m,
  )
})
