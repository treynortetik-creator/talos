import { basename } from 'node:path'
import { headOf } from './shell-words.ts'

/** Commands that only read and search: a protected name as one of their words is a search term, not a path. */
const SEARCHERS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'journalctl', 'less', 'head', 'tail', 'wc'])

// Only the ordinary git search forms qualify. Global options can change the working
// directory or the program git runs, so the hook cwd alone cannot describe them.
export function isSearchCommand(words: string[]): boolean {
  const head = basename(words[0] ?? '')
  if (head !== 'git') return SEARCHERS.has(head)
  return words[1] === 'grep' || (words[1] === 'log' && !words.slice(2).some((w) => longOption(w, '--output')))
}

// A search can read a path as an operand or as an option value. Keep bare names too:
// a single directory name can be the Talos home or a symlink into it.
export function searchPathWords(words: string[]): string[] {
  const paths = words.slice(1).flatMap((word) => {
    if (!word.startsWith('-')) return [word]
    const value = /^--[^=]+=(.+)$/.exec(word) ?? /^-[a-zA-Z]*?f(.+)$/.exec(word)
    // After "--", even a word starting with a dash can be a filename.
    return value?.[1] ? [word, value[1]] : [word]
  })
  if (maySearchWorkingDirectory(words)) paths.push('.')
  return paths
}

// These tools can recursively search cwd when no path follows the pattern. Only
// count operands for option forms whose arity we know. An unknown option might
// consume what looks like a pattern or a directory.
function maySearchWorkingDirectory(words: string[]): boolean {
  const head = basename(words[0] ?? '')
  const args = words.slice(head === 'git' ? 2 : 1)
  if (head === 'git' && !args.some((w) => longOption(w, '--no-index'))) return false
  if (['grep', 'egrep', 'fgrep'].includes(head) && args.every((w) => !w.startsWith('-') || /^-[inHFElw]+$/.test(w)))
    return false
  if (!['rg', 'ag', 'ack', 'grep', 'egrep', 'fgrep', 'git'].includes(head)) return false
  return !plainSearchFiles(head, args)?.length
}

// Return the explicit file operands only when the positional pattern and every
// option can be identified. Unknown syntax cannot establish an absolute scope.
function plainSearchFiles(head: string, args: string[]): string[] | undefined {
  const operands: string[] = []
  let options = true
  for (const word of args) {
    if (options && word === '--') options = false
    else if (options && word.startsWith('-')) {
      if (head === 'git' && word === '--no-index') continue
      if (!/^-[in]+$/.test(word) && !(/^(e|f)?grep$/.test(head) && /^-[rinRH]+$/.test(word))) return undefined
    } else operands.push(word)
  }
  return operands.slice(1)
}

export function hasAbsoluteSearchFiles(words: string[]): boolean {
  const head = basename(words[0] ?? '')
  if (!['rg', 'ag', 'ack', 'grep', 'egrep', 'fgrep'].includes(head)) return false
  const files = plainSearchFiles(head, words.slice(1))
  return !!files?.length && files.every((file) => file.startsWith('/'))
}

// GNU-style parsers (ag and git grep) accept unambiguous long-option prefixes.
function longOption(word: string, name: string): boolean {
  const flag = word.split('=', 1)[0]!
  return flag.length > 2 && name.startsWith(flag)
}

const GIT_OPTIONS_WITH_VALUE = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--config-env',
  '--super-prefix',
])

export function refusedSearchOption(words: string[], namesProtectedFile: boolean): boolean {
  const { i, head } = headOf(words)
  let start = i + 1
  if (head === 'git') {
    // Skip global options to find the subcommand, including options with a separate value.
    while (words[start]?.startsWith('-')) {
      start += GIT_OPTIONS_WITH_VALUE.has(words[start]!) ? 2 : 1
    }
    if (words[start++] !== 'grep') return false
  } else if (head !== 'rg' && head !== 'ag' && head !== 'ack') return false
  const args = words.slice(start)
  for (const [index, word] of args.entries()) {
    // A preceding option may consume "--" as its value. Only trust an unambiguous terminator.
    if (word === '--' && (index === 0 || !args[index - 1]?.startsWith('-'))) break
    // An explicit rg preprocessor can run an arbitrary program on each input anywhere.
    if (head === 'rg' && /^--pre(?:=|$)/.test(word)) return true
    if (!namesProtectedFile) continue
    if (head === 'rg') {
      // -z uses external decompressors. Stop scanning a short cluster at an option that takes a value.
      if (/^--(?:pre-glob|hostname-bin|search-zip)(?:=|$)/.test(word) || /^-[^-ABCEefgMjmdrtTz]*z/.test(word))
        return true
    } else if (head === 'git') {
      if (longOption(word, '--open-files-in-pager') || longOption(word, '--textconv') || /^-[^-ABCefmO]*O/.test(word))
        return true
    } else if (longOption(word, '--pager')) return true
  }
  return false
}
