// The timing lint's Swift rule (a): see the header of scripts/timing-lint.ts. Split out to keep that file under its size budget.
import type { Hit } from './timing-lint.ts'

// ---- (a) Swift: a wait, a deadline or a timeout that does not scale ----------------------------------------------------------
const SWIFT_NUM = String.raw`(\d[\d_]*(?:\.\d+)?)`
/** A number that stands alone as an argument or a value, bare or in one conversion (`UInt32(2_000_000)`); not `5 * waitScale`, not `n + 5`. */
const SWIFT_LONE = String.raw`(?:\w+\(\s*)?${SWIFT_NUM}\s*\)?\s*(?=[,)}]|$)`
const SWIFT_SCALED = /\bwaitScale\b|\bscaled\(|\btimeFactor\b|\bTIME_FACTOR\b/
const SWIFT_WAIT_HINT =
  "scale it (`* waitScale`, TalosTestSupport), wait for the condition with waitUntil(timeout:) or the rig's wait(n), which scale themselves, or say why on this line or the line before: `// timing-ok: <reason>`"
const SWIFT_OK = /\/\/\s*timing-ok:(.*)$/
type SwiftSite = { re: RegExp; ms: (m: RegExpExecArray) => number; over: number }
const num = (x: string | undefined) => Number((x ?? '0').replace(/_/g, ''))
const SWIFT_SITES: SwiftSite[] = [
  // sleeps: a poll step (up to 200 ms) is not a wait
  { re: new RegExp(String.raw`\busleep\(\s*${SWIFT_LONE}`), ms: (m) => num(m[1]) / 1000, over: 200 },
  {
    re: new RegExp(String.raw`\bThread\.sleep\((?:forTimeInterval:\s*)?${SWIFT_LONE}`),
    ms: (m) => num(m[1]) * 1000,
    over: 200,
  },
  { re: new RegExp(String.raw`(?<![.\w])sleep\(\s*${SWIFT_LONE}`), ms: (m) => num(m[1]) * 1000, over: 200 },
  { re: new RegExp(String.raw`\bTask\.sleep\(\s*nanoseconds:\s*${SWIFT_LONE}`), ms: (m) => num(m[1]) / 1e6, over: 200 },
  {
    re: new RegExp(String.raw`\bTask\.sleep\(\s*for:\s*\.seconds\(\s*${SWIFT_LONE}`),
    ms: (m) => num(m[1]) * 1000,
    over: 200,
  },
  {
    re: new RegExp(String.raw`\bTask\.sleep\(\s*for:\s*\.milliseconds\(\s*${SWIFT_LONE}`),
    ms: (m) => num(m[1]),
    over: 200,
  },
  // deadlines: a variable named as a wait's end, given now plus a literal (a date used as test data is not one)
  {
    re: new RegExp(
      String.raw`\b(?:until|deadline|end|stop|expiry|giveUp)\w*\s*=\s*Date\(\)\.addingTimeInterval\(\s*${SWIFT_LONE}`,
    ),
    ms: (m) => num(m[1]) * 1000,
    over: 1000,
  },
  // a wait helper of a test's own (the rig's r.wait and waitUntil scale inside and are skipped before this)
  { re: new RegExp(String.raw`(?<![\w.])(?:\w+\.)?wait\(\s*${SWIFT_LONE}`), ms: (m) => num(m[1]) * 1000, over: 999 },
  {
    re: new RegExp(String.raw`\.now\(\)\s*\+\s*(?:\.seconds\()?\s*${SWIFT_LONE}`),
    ms: (m) => num(m[1]) * 1000,
    over: 1000,
  },
  // a named timeout given a literal (the rig's wait(n), waitUntil(timeout:) and poll(n) scale inside)
  {
    re: new RegExp(String.raw`(?<!\w)(?:\w*[tT]imeout)\s*[:=]\s*${SWIFT_LONE}`),
    ms: (m) => num(m[1]) * 1000,
    over: 999,
  },
]
/** The helpers that multiply their limit by waitScale themselves: the rig's `r.wait` / `r.poll`, and `waitUntil` unless it says `exact`. */
const SWIFT_SELF_SCALED = /\br\.(?:wait|poll)\(|\bwaitUntil\((?![^)]*exact:\s*true)/

/** The Swift test waits that a loaded machine outlasts: see the header, rule (a) swift. */
export function lintSwiftWaits(file: string, text: string): Hit[] {
  if (!file.startsWith('apps/desktop/Tests/')) return [] // the other Swift tests (the iOS app) have no waitScale
  const lines = text.split('\n')
  const out: Hit[] = []
  const reason = (l: string | undefined) => SWIFT_OK.exec(l ?? '')
  lines.forEach((raw, i) => {
    if (/^\s*(\/\/|\*|\/\*)/.test(raw)) return
    const code = raw.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/\/\/.*$/, '')
    const own = reason(raw)
    if (own && !own[1]?.trim()) {
      out.push({
        file,
        line: i + 1,
        rule: 'empty-reason',
        text: raw.trim().slice(0, 140),
        hint: 'a `// timing-ok:` needs a reason',
      })
      return
    }
    if (own || SWIFT_SCALED.test(code) || SWIFT_SELF_SCALED.test(code)) return
    const found = SWIFT_SITES.filter((site) => {
      const m = site.re.exec(code)
      return m && site.ms(m) > site.over
    })
    if (found.length === 0) return
    // a reason on the line before covers one wait, not a line that holds two
    const before = /^\s*\/\//.test(lines[i - 1] ?? '') ? reason(lines[i - 1]) : null
    if (before?.[1]?.trim() && found.length === 1) return
    out.push({ file, line: i + 1, rule: 'unscaled', text: raw.trim().slice(0, 140), hint: SWIFT_WAIT_HINT })
  })
  return out
}
