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
