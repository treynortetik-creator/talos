// The unified line diff shown on schedule cards and for outside changes to AGENTS.md. Pure.

function splitLines(s: string): string[] {
  if (s === '') return []
  const lines = s.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** The lines, with git's marker on the last one when no newline follows it: it then differs from the same words with one. */
function markedLines(s: string): string[] {
  const lines = splitLines(s)
  if (lines.length && !s.endsWith('\n')) lines[lines.length - 1] += '\n\\ No newline at end of file'
  return lines
}

type Op = { t: ' ' | '-' | '+'; line: string }

function diffOps(a: string[], b: string[]): Op[] {
  let pre = 0
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++
  let suf = 0
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++
  const am = a.slice(pre, a.length - suf)
  const bm = b.slice(pre, b.length - suf)
  const mid: Op[] = []
  if (am.length * bm.length > 4_000_000) {
    for (const l of am) mid.push({ t: '-', line: l })
    for (const l of bm) mid.push({ t: '+', line: l })
  } else {
    // LCS table over the differing middle only
    const n = am.length
    const m = bm.length
    const L = new Uint32Array((n + 1) * (m + 1))
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        L[i * (m + 1) + j] =
          am[i] === bm[j]
            ? (L[(i + 1) * (m + 1) + j + 1] as number) + 1
            : Math.max(L[(i + 1) * (m + 1) + j] as number, L[i * (m + 1) + j + 1] as number)
    let i = 0
    let j = 0
    while (i < n && j < m) {
      if (am[i] === bm[j]) {
        mid.push({ t: ' ', line: am[i] as string })
        i++
        j++
      } else if ((L[(i + 1) * (m + 1) + j] as number) >= (L[i * (m + 1) + j + 1] as number)) {
        mid.push({ t: '-', line: am[i++] as string })
      } else {
        mid.push({ t: '+', line: bm[j++] as string })
      }
    }
    while (i < n) mid.push({ t: '-', line: am[i++] as string })
    while (j < m) mid.push({ t: '+', line: bm[j++] as string })
  }
  return [
    ...a.slice(0, pre).map((line) => ({ t: ' ' as const, line })),
    ...mid,
    ...a.slice(a.length - suf).map((line) => ({ t: ' ' as const, line })),
  ]
}

/** Unified line diff (3 lines of context, `@@ -a,b +c,d @@` hunks). '' when the texts are equal. A missing final newline is marked only when it is the only change. */
export function lineDiff(before: string, after: string, context = 3): string {
  let ops = diffOps(splitLines(before), splitLines(after))
  if (!ops.some((o) => o.t !== ' ')) {
    if (before === after) return ''
    // only the final newline differs: mark it here alone, so other diffs (the approval cards) carry no marker
    ops = diffOps(markedLines(before), markedLines(after))
  }
  // old/new line numbers before each op
  const oldNo: number[] = []
  const newNo: number[] = []
  let on = 1
  let nn = 1
  for (const o of ops) {
    oldNo.push(on)
    newNo.push(nn)
    if (o.t !== '+') on++
    if (o.t !== '-') nn++
  }
  const changed = ops.map((o, i) => (o.t === ' ' ? -1 : i)).filter((i) => i >= 0)
  const hunks: Array<[number, number]> = []
  for (const c of changed) {
    const lo = Math.max(0, c - context)
    const hi = Math.min(ops.length - 1, c + context)
    const last = hunks[hunks.length - 1]
    if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi)
    else hunks.push([lo, hi])
  }
  const out: string[] = []
  for (const [lo, hi] of hunks) {
    const slice = ops.slice(lo, hi + 1)
    const oldLen = slice.filter((o) => o.t !== '+').length
    const newLen = slice.filter((o) => o.t !== '-').length
    const oldStart = oldLen === 0 ? (oldNo[lo] as number) - 1 : (oldNo[lo] as number)
    const newStart = newLen === 0 ? (newNo[lo] as number) - 1 : (newNo[lo] as number)
    out.push(`@@ -${oldStart},${oldLen} +${newStart},${newLen} @@`)
    for (const o of slice) out.push(`${o.t}${o.line}`)
  }
  return out.join('\n')
}

/** Past this many cells beforeUpToCut() compares line for line instead, as the diff itself does. 16 KiB of 32-byte rules is half a million. */
const CUT_CELLS_MAX = 4_000_000

/**
 * `before` as far as `after` reaches, for an `after` whose end was cut off (its last line may be half a line). A plain diff would
 * show every line of `before` past the cut as removed, and cutting `before` at the same length goes wrong as soon as a line was added or
 * removed above. So: the start of `before` that turns into `after` with the fewest added and removed lines (the longest such start).
 * `left` holds the lines it leaves out, whole or in part: past the cut, moved, or removed. Which one cannot be told from here, so
 * a caller that shows the diff must show these too.
 */
export function beforeUpToCut(before: string, after: string): { text: string; left: string[] } {
  const a = before.split('\n')
  const b = after.split('\n')
  const last = b.length - 1
  const half = b[last] as string
  const same = (i: number, j: number) => (j === last ? (a[i] as string).startsWith(half) : a[i] === b[j])
  let pre = 0
  while (pre < a.length && pre < last && a[pre] === b[pre]) pre++
  const m = b.length - pre
  const n = Math.min(a.length - pre, 2 * m) // a longer start costs more than adding every line
  let end = Math.min(n, m)
  let endsInHalf = end > 0 && same(pre + end - 1, last)
  if (n * m <= CUT_CELLS_MAX) {
    let prev = Uint32Array.from({ length: m + 1 }, (_, j) => j)
    let best = m
    end = 0
    endsInHalf = false
    for (let i = 1; i <= n; i++) {
      const row = new Uint32Array(m + 1)
      row[0] = i
      for (let j = 1; j <= m; j++) {
        const step = Math.min(prev[j] as number, row[j - 1] as number) + 1
        row[j] = same(pre + i - 1, pre + j - 1) ? Math.min(step, prev[j - 1] as number) : step
      }
      const cost = row[m] as number
      if (cost <= best) {
        // a tie always ends on a line both have: the longer start then shows a changed line as removed and added
        best = cost
        end = i
        endsInHalf = same(pre + i - 1, last) && cost === prev[m - 1]
      }
      prev = row
    }
  }
  const kept = a.slice(0, pre + end)
  const rest = a.slice(pre + end)
  if (rest[rest.length - 1] === '') rest.pop() // the end of the last line, not a line
  const left = rest
  if (endsInHalf) {
    const line = kept[kept.length - 1] as string
    if (line !== half) left.unshift(line) // only its start was compared, or nothing of it
    kept[kept.length - 1] = half
  }
  const text = kept.join('\n')
  return { text: endsInHalf || kept.length === 0 || kept.length === a.length ? text : `${text}\n`, left }
}
