// The kit's docs use a made-up company and chat id that the public rules let through, in kit/ only. One scan of four files shows it.
// The values are put together from parts so this file does not itself hold an address or chat id the repo-wide check would flag.
// gate-reads: scripts/check-no-personal.sh scripts/denylist.generic.txt
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import { ROOT } from './size-report.ts'

it("real-looking data is refused in kit/ too, and the kit's made-up company and chat id outside it", () => {
  const root = mkdtempSync(join(tmpdir(), 'dl-'))
  const acme = `dana${'@'}acme.com\n`
  const chat = (id: string) => `{"chat_${'id'}": ${id}}\n`
  const files = {
    'docs/company.md': acme,
    'docs/chat.md': chat('123456789'),
    'kit/address.md': `mail jordan${'@'}gmail.com\n`,
    'kit/chat.md': chat('987654321'),
    'kit/fine.md': acme + chat('123456789'),
  }
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true })
    writeFileSync(join(root, name), body)
  }
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_') && k !== 'CHECK_EXTRA_RULES'),
  )
  const r = spawnSync('bash', [join(ROOT, 'scripts/check-no-personal.sh'), root], {
    env: { ...env, CHECK_NO_GIT: '1' },
    encoding: 'utf8',
  })
  rmSync(root, { recursive: true, force: true })
  expect(r.status, r.stderr).toBe(1)
  const named = Object.keys(files).filter((f) => r.stderr.includes(`${f}:1`))
  expect(named).toEqual(Object.keys(files).filter((f) => f !== 'kit/fine.md'))
})
