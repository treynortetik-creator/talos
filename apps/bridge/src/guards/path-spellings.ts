// Both spellings of a path under a symlinked root, for the shell guard's path rules (moved out of rules.ts to keep it under its size limit).
/** Both spellings of a path under a symlinked root (`/tmp` and `/private/tmp`), lower-cased: macOS compares names without case. */
export function spellings(p: string): string[] {
  const l = p.toLowerCase()
  const out = [l]
  if (l.startsWith('/private/')) out.push(l.slice('/private'.length))
  // macOS names the data volume's users folder twice: /Users/alex and /System/Volumes/Data/Users/alex are one folder
  const data = '/system/volumes/data'
  if (l.startsWith(`${data}/`)) out.push(l.slice(data.length))
  else if (l.startsWith('/users/')) out.push(`${data}${l}`)
  return out
}
