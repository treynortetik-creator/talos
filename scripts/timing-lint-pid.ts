// The timing lint's rule (e), raw-pid-read: see the header of scripts/timing-lint.ts. Split out to keep that file under its size budget.
import { type Ctx, calls } from './timing-lint.ts'

const PID_HINT =
  'a pid file can exist before the pid is in it ("" reads as 0, and kill(0, 0) never throws): use waitForPid (still starting) or readPid (must be there) from @talos-app/testkit, or // timing-ok: <reason>'
const WAIT_HINT =
  'waitForPid does not scale a number you pass: wrap it in t() from @talos-app/testkit, or leave it out for the default t(10_000), or // timing-ok: <reason>'

/** "pid" as a word or a camel-case part (pidFile, child.pid, PID_FILE, server-pid, readChildPid), not inside rapid, tepid, cupid. */
const PIDISH = /(?<![A-Za-z])(?:pid|Pid|PID)|[a-z0-9]Pid/
/** a function head: `const f = (..) =>`, `const f = async x =>`, or `function f(` */
const FN_HEAD =
  /(?:\b(?:const|let|var)\s+([\w$]+)\s*(?::[^=\n]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[\w$]+)\s*(?::[^={\n]+)?=>|\bfunction\s*\*?\s*([\w$]+)\s*\()/g
/** a fallback after the read: `|| 0` or `?? 0`, past any .trim() style calls and closing parens */
const ZERO_FALLBACK = /^\s*(?:\.\s*\w+\s*\([^)]*\)\s*)*\)*\s*(?:\|\||\?\?)\s*0(?![\w.])/

/** Has an arrow's expression body ended within `body`: a `;`, or a line end after it began, outside (), [] and {}? */
function exprEnded(body: string): boolean {
  let depth = 0
  let begun = false
  for (const ch of body) {
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (--depth < 0) return true // the enclosing call or block closed
    } else if (depth === 0 && (ch === ';' || (ch === '\n' && begun))) return true
    if (!/\s/.test(ch)) begun = true
  }
  return false
}

/** Is `at` inside the body of a function whose name says pid? (The nearest earlier head whose braces have not closed.) */
function inPidFunction(masked: string, at: number): boolean {
  const before = masked.slice(Math.max(0, at - 800), at)
  for (const m of [...before.matchAll(FN_HEAD)].reverse()) {
    const name = (m[1] ?? m[2]) as string
    const body = before.slice(m.index + m[0].length)
    // an arrow with an expression body (no `{`) ends at its first `;` or line end outside brackets, once it has started
    if (m[1] !== undefined && !/^\s*\{/.test(body)) {
      if (exprEnded(body)) continue
      return PIDISH.test(name)
    }
    let depth = 0
    let open = false
    for (const ch of body) {
      if (ch === '{') {
        depth++
        open = true
      } else if (ch === '}') depth--
      if (open && depth <= 0) break
    }
    if (open && depth <= 0) continue // that function ended before `at`
    return PIDISH.test(name)
  }
  return false
}

/** (e): a pid file read as a bare number. Strings are blanked in `masked`, so the path is read from the original text. */
export function scanPidReads(c: Ctx, text: string): void {
  const { masked, file } = c
  const hit = (at: number, end: number) => {
    const line = c.lineOf(at)
    const lineStart = masked.lastIndexOf('\n', at - 1) + 1
    const head = masked.slice(lineStart, at)
    // the result goes to a pid-named target, also through a ternary: `const pid = ok ? Number(readFileSync(f)) : 0`
    const target = [...head.matchAll(/([\w$]*)\s*(?::[^=\n]+)?=(?!=)/g)].some((m) => PIDISH.test(m[1] as string))
    const fallback = ZERO_FALLBACK.test(masked.slice(end + 1, end + 80).split('\n')[0] as string)
    if (target || fallback || PIDISH.test(text.slice(at, end)) || inPidFunction(masked, at))
      c.add({ file, line, rule: 'raw-pid-read', text: c.shown(line), hint: PID_HINT })
  }
  for (const k of calls(masked, /(?<![\w$.])(?:Number|parseInt)\s*\(/g)) {
    const arg = masked.slice(k.open, k.close)
    if (/\breadFileSync\s*\(/.test(arg)) hit(k.at, k.close)
  }
  for (const k of calls(masked, /\+\s*(?:[\w$]+\.)?readFileSync\s*\(/g)) {
    const before = masked
      .slice(0, k.at)
      .trimEnd()
      .replace(/(?<![\w$.])(?:return|await|yield)$/, '')
      .slice(-1)
    if (/[\w$)\]]/.test(before)) continue // a sum, not a unary plus (`return +x` is unary)
    hit(k.at, k.close)
  }
  // waitForPid(file, ms): unlike the testkit's waitFor, it does not scale a number passed in, so a raw literal is an unscaled wait
  for (const k of calls(masked, /(?<![\w$.])waitForPid\s*\(/g)) {
    const a = k.args[1]
    const v = a && c.ev(a)
    if (!a || !v || v.scaled || v.ms <= 50) continue
    const line = c.argLine(a)
    c.add({ file, line, rule: 'unscaled', text: c.shown(line), hint: WAIT_HINT, touch: c.touch(v.refs) }, [
      line,
      c.lineOf(k.at),
    ])
  }
}
