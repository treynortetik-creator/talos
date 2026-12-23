// A model of how Claude Code matches a path permission rule, for the rules the planner reads a carried fence with (state-fence.ts)
// and the permission tests judge it with (test/supervisor/rule-matcher.ts). Read from Claude Code 2.1.330's bundle and its behaviour
// on Edit and `sed -i`: only a trailing `/**` is stripped from the rule; the rest is a gitignore pattern (the `ignore` package; it is
// not in the lockfile, so this is written out, and test/supervisor/path-rule.test.ts checks it against git itself). A pattern names a
// path when it matches the path, or a folder above it (a pattern that names a folder names what is under it), without regard to case.
// So `<p>/**` names `<p>` itself, `<p>/` is a folder rule (the path is tried with and without its slash: it names `<p>` too), and
// `<p>/*` names what is under `<p>` and neither `<p>` nor `<p>/`. `*` stays inside a name, `**/` is any folders (none too), `?` is one
// character, `[a-z]` a class (`[!a]` and `[^a]` are not "not a": see charClass), a backslash makes the next character itself, doubled
// slashes and `.` / `..` segments are cleaned lexically; `~/` is the home it is expanded against. Rules that cannot be judged here
// (relative forms) name nothing.
import { posix } from 'node:path'

const literal = (c: string) => c.replace(/[.+^${}()|[\]\\*?/-]/g, '\\$&')

/**
 * One character class `[...]` starting at `from` as a regular expression and the index after it, or null when it never closes. As
 * Claude Code reads it, which is not as git does: `!` and `^` are ordinary members (never "not"), the first `]` closes the class (an
 * empty one matches nothing), a class with an escaped `]` matches nothing, and neither does a range that runs backwards.
 */
function charClass(pattern: string, from: number): { re: string; end: number } | null {
  let body = ''
  let dead = false
  /** The member at `k` (a backslash makes the next character itself) and the index after it. */
  const member = (k: number): [string, number] => {
    if (pattern.charAt(k) !== '\\' || k + 1 >= pattern.length) return [pattern.charAt(k), k + 1]
    if (pattern.charAt(k + 1) === ']') dead = true
    return [pattern.charAt(k + 1), k + 2]
  }
  for (let k = from + 1; k < pattern.length; ) {
    if (pattern.charAt(k) === ']') return { re: dead ? '[]' : `(?!/)[${body}]`, end: k + 1 }
    const [lo, next] = member(k)
    k = next
    if (pattern.charAt(k) === '-' && k + 1 < pattern.length && pattern.charAt(k + 1) !== ']') {
      const [hi, after] = member(k + 1)
      k = after
      if (lo <= hi) body += `${literal(lo)}-${literal(hi)}`
    } else body += literal(lo)
  }
  return null
}

/** The pattern as a whole-path regular expression (case-insensitive). */
function patternRegex(pattern: string): RegExp {
  let out = ''
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern.charAt(i)
    if (c === '\\' && i + 1 < pattern.length) {
      out += literal(pattern.charAt(i + 1))
      i++
    } else if (c === '[') {
      const cls = charClass(pattern, i)
      if (cls) {
        out += cls.re
        i = cls.end - 1
      } else out += literal(c)
    } else if (c === '*' && pattern.charAt(i + 1) === '*') {
      // `**/` is any folders (none too); a trailing or inner `**` is anything
      if (pattern.charAt(i + 2) === '/') {
        out += '(?:.*/)?'
        i += 2
      } else {
        out += '.*'
        i += 1
      }
    } else if (c === '*')
      out += i === pattern.length - 1 && pattern.charAt(i - 1) === '/' ? '[^/]+' : '[^/]*' // a final `/*`: something after the slash
    else if (c === '?') out += '[^/]'
    else out += literal(c)
  }
  return new RegExp(`^${out}$`, 'i')
}

/**
 * Whether the rule's path pattern (the text inside `Tool( )`) names `path`. `//abs` is an absolute path, `~/x` is under `home` (a
 * `~` rule with no home names nothing); any other form (relative to the project, to the settings file) is not judged: false.
 */
export function ruleNames(pattern: string, path: string, home?: string): boolean {
  let abs: string
  if (pattern.startsWith('//')) abs = pattern.slice(1)
  else if (pattern.startsWith('~/') && home) abs = `${home.replace(/\/+$/, '')}/${pattern.slice(2)}`
  else return false
  // trailing spaces are not part of a gitignore pattern (an escaped one is); doubled slashes and `.`/`..` are cleaned
  abs = posix.normalize(abs.replace(/(?<!\\)\s+$/, ''))
  if (abs.endsWith('/**')) abs = abs.slice(0, -3)
  abs = abs.replace(/\/+$/, '') || '/'
  const re = patternRegex(abs)
  const x = posix.normalize(path).replace(/(?<=.)\/+$/, '')
  // the path itself and every folder above it: a pattern that names a folder names what is under it
  for (let p = x; ; p = posix.dirname(p)) {
    if (re.test(p)) return true
    if (p === '/' || p === '.') return false
  }
}
