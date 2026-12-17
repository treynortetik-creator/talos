// wiki-lint reads quoted frontmatter values (valid YAML) the way the rest of the kit does
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, test } from 'vitest'

const KIT = resolve(import.meta.dirname, '../kit')

function lint(alpha: string) {
  const w = join(mkdtempSync(join(tmpdir(), 'wl-')), 'wiki')
  mkdirSync(w)
  writeFileSync(join(w, 'alpha.md'), alpha)
  writeFileSync(
    join(w, 'beta.md'),
    '---\ntitle: Beta\ntype: concept\nstatus: living\ncreated: 2026-11-01\nupdated: 2026-12-01\ndescription: Beta notes\n---\nSee [[alpha]] and [[alpha]].\n',
  )
  writeFileSync(join(w, '_index.md'), '- [[alpha]]\n- [[beta]]\n')
  return spawnSync('python3', [join(KIT, 'scripts/wiki-lint.py'), w], { encoding: 'utf8' })
}

test('wiki-lint accepts quoted dates, status and type', () => {
  const r = lint(
    '---\ntitle: Alpha\ntype: "concept"\nstatus: "living"\ncreated: "2026-11-01"\nupdated: \'2026-12-01\'\ndescription: Alpha notes\n---\nSee [[beta]] and [[beta]].\n',
  )
  expect(r.stdout).toContain('FRONTMATTER VALUES: 0')
  expect(r.stdout).toContain('UNKNOWN TYPE (not in the documented vocabulary): 0')
  expect(r.status).toBe(0)
})

test('wiki-lint still rejects a bad quoted value', () => {
  const r = lint(
    '---\ntitle: Alpha\ntype: concept\nstatus: "bogus"\ncreated: "2026-13-45x"\nupdated: 2026-12-01\ndescription: Alpha notes\n---\nSee [[beta]] and [[beta]].\n',
  )
  expect(r.stdout).toContain('FRONTMATTER VALUES: 2')
  expect(r.status).toBe(1)
})
