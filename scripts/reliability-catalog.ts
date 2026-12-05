// Reads docs/RELIABILITY.md (the reliability catalog: one table of rows, each a failure class with a trigger, a check and an
// incident) and the class rules of CODING_STANDARDS.md. Pure: text in, rows out; the selector (reliability-select.ts) matches
// them against a patch. A malformed table throws CatalogError, never a quietly shorter list.

export class CatalogError extends Error {}

/** A path term: a glob (`{a,b/**}`, `*` stays inside a folder, `**` crosses folders) or a named set; `not` (written `!`) negates it. */
export type PathTerm = { kind: 'glob' | 'set'; src: string; not?: boolean }
/** One alternative of a trigger: a path, a changed-line regex, or both (they must hold in the SAME file). */
export type Alt = { path?: PathTerm; re?: RegExp }
export type Row = { id: string; class: string; trigger: Alt[]; triggerText: string; check: string; incident: string }

/** Named path sets a trigger may use in place of a glob. */
export const SETS: Record<string, string> = {
  tests:
    '{**/test/**,**/tests/**,**/__tests__/**,**/*.test.*,**/*.spec.*,**/*Tests.swift,**/*Tests/**,e2e/**,**/*-test.sh,**/test-*.sh}',
  // files a regex-only trigger never reads: prose, the eval's own stored cases and patches
  docs: '{**/*.md,docs/**,evals/**,**/*.patch}',
  // what a code-only row leaves out: test files and prose (`!tests-or-docs`)
  'tests-or-docs':
    '{**/test/**,**/tests/**,**/__tests__/**,**/*.test.*,**/*.spec.*,**/*Tests.swift,**/*Tests/**,e2e/**,**/*-test.sh,**/test-*.sh,**/*.md,docs/**,evals/**,**/*.patch}',
}

/** A glob as a regular expression over a whole repo-relative path. Throws on an unbalanced `{` or `[`. */
export function compileGlob(src: string): RegExp {
  let out = ''
  let depth = 0
  for (let i = 0; i < src.length; i++) {
    const c = src[i] as string
    if (c === '*') {
      if (src[i + 1] === '*') {
        if (src[i + 2] === '/') {
          out += '(?:.*/)?'
          i += 2
        } else {
          out += '.*'
          i++
        }
      } else out += '[^/]*'
    } else if (c === '?') out += '[^/]'
    else if (c === '{') {
      depth++
      out += '(?:'
    } else if (c === '}') {
      if (!depth) throw new Error(`unbalanced } in glob ${src}`)
      depth--
      out += ')'
    } else if (c === ',' && depth) out += '|'
    else if (c === '[') {
      const j = src.indexOf(']', i + 2)
      if (j < 0) throw new Error(`unbalanced [ in glob ${src}`)
      out += src.slice(i, j + 1)
      i = j
    } else out += c.replace(/[.+^$()|\\]/g, '\\$&')
  }
  if (depth) throw new Error(`unbalanced { in glob ${src}`)
  return new RegExp(`^${out}$`)
}

const compiled = new Map<string, RegExp>()
/** Whether a repo-relative path is in a path term. */
export function pathMatches(t: PathTerm, path: string): boolean {
  const hit = globMatches(t, path)
  return t.not ? !hit : hit
}

/** Whether a changed file (all its names: a rename has two) satisfies a path term. A negated term needs every name outside it. */
export function termHolds(t: PathTerm, paths: string[]): boolean {
  return t.not ? paths.every((p) => pathMatches(t, p)) : paths.some((p) => pathMatches(t, p))
}

function globMatches(t: PathTerm, path: string): boolean {
  const src = t.kind === 'set' ? (SETS[t.src] as string) : t.src
  let re = compiled.get(src)
  if (!re) {
    re = compileGlob(src)
    compiled.set(src, re)
  }
  return re.test(path)
}

const TERM = /`([^`]*)`/g

function parseTerm(raw: string): { path?: PathTerm; re?: RegExp } {
  const not = raw.startsWith('!')
  const text = not ? raw.slice(1) : raw
  if (not && text.startsWith('/')) throw new CatalogError(`"!" goes on a path term, not a regex: ${raw}`)
  if (text.startsWith('/')) {
    if (!text.endsWith('/i') || text.length < 4) throw new CatalogError(`regex ${text} must look like /.../i`)
    try {
      return { re: new RegExp(text.slice(1, -2), 'i') }
    } catch (e) {
      throw new CatalogError(`regex ${text} does not compile: ${(e as Error).message}`)
    }
  }
  if (!text) throw new CatalogError('an empty term')
  if (text in SETS) return { path: { kind: 'set', src: text, ...(not ? { not } : {}) } }
  try {
    compileGlob(text)
  } catch (e) {
    throw new CatalogError((e as Error).message)
  }
  return { path: { kind: 'glob', src: text, ...(not ? { not } : {}) } }
}

/** `a`, `a + b` (a path, then a regex), alternatives joined by ` OR `; every term in backticks. */
export function parseTrigger(cell: string): Alt[] {
  const text = cell.trim()
  const terms = [...text.matchAll(TERM)]
  if (!terms.length) throw new CatalogError(`trigger has no backticked term: ${text}`)
  // everything between the terms must be exactly " + " or " OR "
  let at = 0
  const seps: string[] = []
  for (const m of terms) {
    const gap = text.slice(at, m.index)
    if (at === 0 ? gap !== '' : gap !== ' + ' && gap !== ' OR ')
      throw new CatalogError(`trigger syntax near "${gap}": ${text}`)
    if (at) seps.push(gap)
    at = (m.index as number) + m[0].length
  }
  if (text.slice(at) !== '') throw new CatalogError(`trigger syntax after the last term: ${text}`)
  const alts: Alt[] = []
  let cur: Alt = {}
  terms.forEach((m, i) => {
    const t = parseTerm(m[1] as string)
    const joined = i > 0 && seps[i - 1] === ' + '
    if (!joined && i > 0) {
      alts.push(cur)
      cur = {}
    }
    if (joined) {
      if (!cur.path || cur.re || !t.re) throw new CatalogError(`"+" joins a path and then a regex: ${text}`)
      cur.re = t.re
    } else Object.assign(cur, t)
  })
  alts.push(cur)
  return alts
}

const CELLS = /(?<!\\)\|/

/** The catalog's table. Throws CatalogError on any malformed row, a repeated id, or no rows at all. */
export function parseCatalog(md: string): Row[] {
  const rows: Row[] = []
  const seen = new Set<string>()
  let header = false
  for (const [n, line] of md.split('\n').entries()) {
    if (!line.startsWith('|')) continue
    const cells = line
      .replace(/^\|/, '')
      .replace(/\|\s*$/, '')
      .split(CELLS)
      .map((c) => c.replace(/\\\|/g, '|').trim())
    if (!header) {
      if (cells[0] !== 'id') continue
      if (cells.join(',') !== 'id,class,trigger,check,incident')
        throw new CatalogError(`line ${n + 1}: the table's columns are id, class, trigger, check, incident`)
      header = true
      continue
    }
    if (cells.every((c) => /^:?-+:?$/.test(c))) continue
    const where = `line ${n + 1}`
    if (cells.length !== 5) throw new CatalogError(`${where}: ${cells.length} cells, expected 5`)
    const [id, cls, trig, check, incident] = cells as [string, string, string, string, string]
    if (!/^R-[1-9]\d*$/.test(id)) throw new CatalogError(`${where}: id ${id} is not R-<number>`)
    if (seen.has(id)) throw new CatalogError(`${where}: id ${id} is repeated`)
    seen.add(id)
    if (!cls || !check || !incident)
      throw new CatalogError(`${where} (${id}): class, check and incident must not be empty`)
    let trigger: Alt[]
    try {
      trigger = parseTrigger(trig)
    } catch (e) {
      throw new CatalogError(`${where} (${id}): ${(e as Error).message}`)
    }
    rows.push({ id, class: cls, trigger, triggerText: trig, check, incident })
  }
  if (!header) throw new CatalogError('no table with the columns id, class, trigger, check, incident')
  if (!rows.length) throw new CatalogError('the table has no rows')
  return rows
}

/** Each class of CODING_STANDARDS.md (a `###` heading with a Rule bullet, number stripped) mapped to its whole Rule bullet. */
export function parseStandards(md: string): Map<string, string> {
  const out = new Map<string, string>()
  const lines = md.split('\n')
  let cls = ''
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i] as string
    if (l.startsWith('## ')) cls = ''
    const h = /^### (?:\d+\.\s*)?(.+?)\s*$/.exec(l)
    if (h) cls = h[1] as string
    else if (cls && l.startsWith('- **Rule:**')) {
      const bullet = [l]
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1] as string)) bullet.push(lines[++i] as string)
      out.set(cls, bullet.join('\n'))
    }
  }
  return out
}
