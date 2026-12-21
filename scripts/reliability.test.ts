// gate-reads: docs/RELIABILITY.md CODING_STANDARDS.md
// The reliability catalog (docs/RELIABILITY.md): every row parses, names a class that CODING_STANDARDS.md has, has triggers whose
// regexes compile, a check and an incident; every class has a row; ids are unique and never move. Written red first.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CatalogError, compileGlob, parseCatalog, parseStandards } from './reliability-catalog.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const catalogText = readFileSync(join(root, 'docs', 'RELIABILITY.md'), 'utf8')
const standardsText = readFileSync(join(root, 'CODING_STANDARDS.md'), 'utf8')
const rows = parseCatalog(catalogText)
const standards = parseStandards(standardsText)

// Row ids are never reused or moved to another class. A new row takes the next number; a retired row stays in the table.
const PINNED: Record<string, string> = {
  'R-1': 'Claimed but not there',
  'R-2': 'Claimed but not there',
  'R-3': 'Two sides disagree',
  'R-4': 'Two sides disagree',
  'R-5': 'Two sides disagree',
  'R-6': 'Wrong identity',
  'R-7': 'Wrong identity',
  'R-8': 'Wrong identity',
  'R-9': 'Tests that prove the mock',
  'R-10': 'Tests that prove the mock',
  'R-11': 'Tests that prove the mock',
  'R-12': 'Tests that prove the mock',
  'R-13': 'Silent failure',
  'R-14': 'Silent failure',
  'R-15': 'Silent failure',
  'R-16': 'Unhappy UI states',
  'R-17': 'Unhappy UI states',
  'R-18': 'Unhappy UI states',
  'R-19': 'Unhappy UI states',
  'R-20': 'One path skips the guard',
  'R-21': 'One path skips the guard',
  'R-22': 'One path skips the guard',
  'R-23': 'One path skips the guard',
  'R-24': 'Off does not reach live things',
  'R-25': 'Off does not reach live things',
  'R-26': 'Off does not reach live things',
  'R-27': 'Time assumptions',
  'R-28': 'Time assumptions',
  'R-29': 'Time assumptions',
  'R-30': 'Races',
  'R-31': 'Races',
  'R-32': 'Races',
  'R-33': 'Races',
  'R-34': 'Races',
  'R-35': 'Trust',
  'R-36': 'Trust',
  'R-37': 'Trust',
  'R-38': 'Environment',
  'R-39': 'Environment',
  'R-40': 'One path skips the guard',
  'R-41': 'Wrong identity',
  'R-42': 'Trust',
}

describe('docs/RELIABILITY.md', () => {
  it('has rows, and each one parses with a trigger, a check and an incident', () => {
    expect(rows.length).toBeGreaterThanOrEqual(40)
    for (const r of rows) {
      expect(r.id, r.id).toMatch(/^R-[1-9]\d*$/)
      expect(r.trigger.length, `${r.id} trigger`).toBeGreaterThan(0)
      expect(r.check.length, `${r.id} check`).toBeGreaterThan(20)
      expect(r.incident, `${r.id} incident`).toMatch(
        /^(follow-ups \d{4}-\d{2}-\d{2}:\d+(,\d+)*|commit [0-9a-f]{7,40})(; (follow-ups \d{4}-\d{2}-\d{2}:\d+(,\d+)*|commit [0-9a-f]{7,40}))*$/,
      )
    }
  })

  it("every row's class is a class heading of CODING_STANDARDS.md, and every one of the twelve has a row", () => {
    expect([...standards.keys()].sort()).toHaveLength(12)
    for (const r of rows) expect(standards.has(r.class), `${r.id}: ${r.class}`).toBe(true)
    const used = new Set(rows.map((r) => r.class))
    for (const name of standards.keys()) expect(used.has(name), `no row for ${name}`).toBe(true)
  })

  it('every trigger regex and glob compiles, and a regex or path term is never empty', () => {
    for (const r of rows)
      for (const alt of r.trigger) {
        if (alt.re) expect(() => new RegExp(alt.re.source, alt.re.flags), r.id).not.toThrow()
        if (alt.path?.kind === 'glob') expect(() => compileGlob(alt.path?.src ?? ''), r.id).not.toThrow()
        expect(alt.path || alt.re, r.id).toBeTruthy()
      }
  })

  it('ids are unique, in order, and every pinned id is still there with its class', () => {
    const ids = rows.map((r) => r.id)
    expect(new Set(ids).size).toBe(ids.length)
    const nums = ids.map((i) => Number(i.slice(2)))
    expect(nums).toEqual([...nums].sort((a, b) => a - b))
    for (const [id, cls] of Object.entries(PINNED)) expect(rows.find((r) => r.id === id)?.class, id).toBe(cls)
  })

  it('no row quotes a name, host or personal path', () => {
    expect(catalogText).not.toMatch(/\/(Users|home)\/(?!alex\b)\w+/)
  })

  it('the always-on core is path-only: approval, card, auth, enrollment, signing and key paths select Wrong identity and Trust', () => {
    const core = rows.filter((r) => r.trigger.every((t) => t.path && !t.re) && /^R-4[12]$/.test(r.id))
    expect(core.map((r) => r.class).sort()).toEqual(['Trust', 'Wrong identity'])
  })
})

describe('the parser refuses a malformed catalog', () => {
  const head = '| id | class | trigger | check | incident |\n|---|---|---|---|---|\n'
  const good = '| R-1 | Races | `/retry/i` | Check that it runs once and replays are safe. | commit abcdef1 |\n'
  it('takes a good row', () => {
    expect(parseCatalog(head + good)).toHaveLength(1)
  })
  it('takes a negated path term (!set or !glob) before a regex, and refuses ! on a regex', () => {
    const r = parseCatalog(head + good.replace('`/retry/i`', '`!tests-or-docs` + `/retry/i`'))
    expect(r[0]?.trigger[0]?.path).toEqual({ kind: 'set', src: 'tests-or-docs', not: true })
    expect(parseCatalog(head + good.replace('`/retry/i`', '`!a/**` + `/retry/i`'))[0]?.trigger[0]?.path?.not).toBe(true)
    expect(() => parseCatalog(head + good.replace('`/retry/i`', '`!/retry/i`'))).toThrow(CatalogError)
  })
  it('refuses a row with the wrong number of cells, a bad id, a repeated id, a bad regex, a bad glob join or no rows', () => {
    const bad = [
      '| R-1 | Races | `/retry/i` | check | \n',
      good.replace('R-1', 'X-1'),
      good + good,
      good.replace('/retry/i', '/(/i'),
      good.replace('`/retry/i`', '`a/**` + `b/**`'),
      good.replace('`/retry/i`', '/retry/i'),
      '',
    ]
    for (const b of bad) expect(() => parseCatalog(head + b), b).toThrow(CatalogError)
  })
})
