// What an undo leaves as it is because its point never held it, said in one or two sentences wherever the owner or the agent
// hears how an undo went (#2231): a repository of its own inside the folder, and a file Talos could not save. None of it
// was compared either, so nothing here may ever be said to match.
import { clipUnits } from '@talos-app/protocol'
import { showName } from './names.ts'

export type NotHeld = { nested?: string[]; nestedUnknown?: true; notSaved?: string[] }

/** A package an installer put there: often thousands of hard links into a shared store, so they are counted, not named. */
export const isPkg = (p: string): boolean => /(^|\/)node_modules\//.test(p)
export const pkgCount = (n: number): string => `${n} ${n === 1 ? 'file' : 'files'} under node_modules`

/** A name on one line: a line break or another control character in it shows as its code. */
export const lineName = (p: string): string =>
  showName(p).replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, (c) => {
    const code = (c.codePointAt(0) as number).toString(16).toUpperCase()
    return code.length > 2 ? `\\u${code.padStart(4, '0')}` : `\\x${code.padStart(2, '0')}`
  })

/** Up to 5 whole names in at most `max` characters, then how many more there are. Only a first name too long by itself is cut. */
export function wholeNames(paths: readonly string[], max: number): string {
  const shown: string[] = []
  let size = 0
  for (const p of paths.slice(0, 5)) {
    const name = lineName(p)
    if (size + name.length > max) {
      if (!shown.length) shown.push(`${clipUnits(name, max - 1)}…`)
      break
    }
    shown.push(name)
    size += name.length + 2
  }
  return `${shown.join(', ')}${paths.length > shown.length ? ` and ${paths.length - shown.length} more` : ''}`
}

/** The sentences, or '' when the point held everything. Each list of names gets at most `max` characters. */
export function notUndone(p: NotHeld, max: number): string {
  const nested = p.nested ?? []
  const files = (p.notSaved ?? []).filter((f) => !isPkg(f))
  const pkgs = (p.notSaved ?? []).length - files.length
  const saved = [files.length ? wholeNames(files, max) : '', pkgs ? pkgCount(pkgs) : ''].filter(Boolean).join(', and ')
  return [
    nested.length === 1
      ? `Not undone: a Git repository inside this folder (${wholeNames(nested, max)}). Any change in it stays.`
      : nested.length
        ? `Not undone: ${nested.length} Git repositories inside this folder (${wholeNames(nested, max)}). Any change in them stays.`
        : '',
    p.nestedUnknown ? "Talos couldn't check for Git repositories inside this folder; any change in one stays." : '',
    saved ? `Not saved, so left as is: ${saved}.` : '',
  ]
    .filter(Boolean)
    .join(' ')
}
