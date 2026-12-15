// Main's launch arguments with one flag changed (`/model x` and `/effort x` keep their value in the saved arguments).
import { skipsNext } from './worker-policy.ts'

/**
 * The arguments with every use of a flag taken out and, for a value, one `--flag value` put back before a `--` (or at the end). Words
 * that are another flag's value are left alone (read as Claude Code reads them). `null` leaves the flag out.
 */
export function withFlagValue(args: readonly string[], flag: string, value: string | null): string[] {
  const out: string[] = []
  let at = -1
  for (let k = 0; k < args.length; k++) {
    const a = args[k] as string
    if (a === '--') {
      at = out.length
      out.push(...args.slice(k))
      break
    }
    if (a === flag) {
      k++
      continue
    }
    if (a.startsWith(`${flag}=`)) continue
    out.push(a)
    if (skipsNext(args, k) && k + 1 < args.length) out.push(args[++k] as string)
  }
  if (value !== null) out.splice(at < 0 ? out.length : at, 0, flag, value)
  return out
}
