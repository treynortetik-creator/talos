// Which name and address a commit in a command carries, for its card. Only the plain way to commit is read: a few steps of git before it,
// known options, nothing in the project that can step in. Then git itself is asked. Everything else that may commit reads as `unclear`.
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import type { CommitAuthorT } from '@talos-app/protocol'
import { loginEnvOf } from '../supervisor/login-env-file.ts'
import { gitWord } from '../talos-python.ts'
import { commitsPlainly } from './git-look.ts'

/** Git's own verbs that write no commit: no short name can take the place of one. */
const NO_COMMIT =
  /^(?:add|apply|archive|bisect|blame|branch|cat-file|check-ignore|checkout|clean|clone|config|describe|diff|fetch|for-each-ref|gc|grep|help|init|log|ls-files|ls-remote|ls-tree|merge-base|mv|push|reflog|remote|reset|restore|rev-list|rev-parse|rm|shortlog|show|show-ref|sparse-checkout|stash|status|submodule|switch|symbolic-ref|tag|var|version|worktree)$/
const VERBS =
  /(?:^|[;&|({`\n]|\b(?:do|then|else|command|env|exec)\s)[ \t]*(?:\w+=\S*\s+)*(?:[\w./~-]*\/)?git(?:\s+(?:-[cC]\s+\S+|-(?![cC]\s)\S+))*\s+([^\s;&|)-][^\s;&|)]*)/g
/** Whether git may commit in it, however it is written: `commit` stands beside git, or a verb that is none of those. */
function mayCommit(command: string): boolean {
  const loose = command.replace(/\\\n/g, ' ').replace(/["'\\]/g, '')
  if (!/(?<![\w.-])git(?![\w.-])/.test(loose)) return false
  return /(?<![\w-])commit(?![\w-])/.test(loose) || [...loose.matchAll(VERBS)].some((m) => !NO_COMMIT.test(m[1] ?? ''))
}

/** A message as Claude Code writes it (`"$(cat <<'EOF'` …), 'anything', or "no $, ` or odd backslash". */
const TEXT = /"\$\(cat <<'(\w{1,20})'\n([\s\S]*?\n)??\1\n[ \t]*\)"|'([^']*)'|"((?:[^"\\$`]|\\["\\$`])*)"/g
type Step = { words: string[]; after: string }
/** The programs of a command with their words, and what stands before each; null for anything a shell would do more with. */
function steps(command: string): Step[] | null {
  const texts: string[] = []
  let odd = command.length > 20_000 || command.includes('\ue000')
  const flat = command.replace(TEXT, (_, end?: string, body?: string, single?: string, double?: string) => {
    // the message ends at the first line that is only its end word
    odd ||= end !== undefined && body?.split('\n').includes(end) === true
    return `\ue000${texts.push(body ?? single ?? double?.replace(/\\(["\\$`])/g, '$1') ?? '') - 1}\ue000`
  })
  const parts = flat.replace(/(?<=[ \t])\d?>(?:&[12]|\/dev\/null)(?![^\s;|])/g, '').split(/(&&|\|\||[|;\n])/)
  const out: Step[] = []
  let after = '&&'
  for (let i = 0; i < parts.length && !odd; i += 2) {
    const [part = '', joint = '\n'] = parts.slice(i, i + 2)
    const words = part.split(/[ \t]+/).filter((w) => w !== '')
    odd = /['"\\$`&<>(){}#!*?[\]]|[^\S \t]/.test(part) || (words.length === 0 && joint !== '\n')
    if (words.length === 0) continue
    out.push({ words: words.map((w) => w.replace(/\ue000(\d+)\ue000/g, (_, n) => texts[n] as string)), after })
    after = joint
  }
  return odd ? null : out
}

/** A `git commit` with a message (without one an editor starts), files, and options that change neither who nor how; a mark stands between its words. */
const PLAIN =
  /^git\ue000commit(?=(?:\ue000(?!--\ue000)[^\ue000]*)*?\ue000(?:-[aqsvn]*m|--message=))(?:\ue000(?:[^-\ue000][^\ue000]*|-[aqsvn]*m(?:[^\ue000]+|\ue000[^\ue000]*)|-[aqsvn]+|--message=[^\ue000]*|--(?:all|quiet|signoff|verbose|no-verify|allow-empty)?))*$/

/** What git says it would use in `cwd`, with `set` on top; it guesses nothing from the Mac's own name. The first question without an answer ends it. */
function ident(cwd: string, set: readonly string[], home: string, talosHome: string): CommitAuthorT {
  const env = { ...process.env, ...loginEnvOf(talosHome), HOME: home, LC_ALL: 'C' }
  if (Object.keys(env).some((k) => /^GIT_(?:AUTHOR|COMMITTER|DIR|WORK_TREE|COMMON_DIR)/.test(k))) return 'unclear'
  const git = (...args: string[]) =>
    spawnSync(gitWord(env), ['-C', cwd, ...args], { encoding: 'utf8', env, timeout: 2_000 })
  const own = git('-c', 'user.useConfigOnly=true', ...set.flatMap((s) => ['-c', s]), 'var', 'GIT_AUTHOR_IDENT')
  if (/^fatal: no (?:name|email) was given and auto-detection is disabled$/m.test(own.stderr ?? ''))
    return 'EMAIL' in env ? 'unclear' : 'none'
  const [, name = '', email = ''] = /^(.*) <([^<>]*)> \d+ [+-]\d+\s*$/.exec(own.stdout ?? '') ?? []
  if (!name || !email || name.length > 100 || email.length > 100) return 'unclear'
  // settings, the person's own too, that bring another name or a hook; and a commit under way that keeps its first author (1: git found none)
  const more = '^(hook\\.|core\\.hookspath$|author\\.|committer\\.|extensions\\.worktreeconfig$)'
  if (git('config', '--name-only', '--get-regexp', more).status !== 1) return 'unclear'
  if (git('rev-parse', '-q', '--verify', 'CHERRY_PICK_HEAD').status !== 1) return 'unclear'
  return commitsPlainly(cwd) ? { name, email } : 'unclear'
}

/** The author of the commit in `command`; undefined when there is no commit in it. */
export function commitAuthor(command: string, cwd = '', home = '', talosHome = ''): CommitAuthorT | undefined {
  if (!mayCommit(command)) return undefined
  const all = cwd === '' ? null : steps(command)
  if (!all) return 'unclear'
  let at = cwd
  let sure = true // every step before this one has worked, or it would not run
  const set: string[] = []
  let ask: string | undefined
  let pushed = false // a push may start a program of the project's
  for (const { words, after } of all) {
    sure &&= after === '&&'
    const [program = '', ...args] = words
    const [verb = '', key = '', value, ...rest] = args[1] === '--local' ? args.toSpliced(1, 1) : args
    // these only read, unless `rg` is told to start a program
    if (/^(?:echo|head|tail|grep)$/.test(program) || (program === 'rg' && !args.some((a) => /^--(?:pre|host)/.test(a))))
      continue
    // any other folder name may be looked up somewhere else (CDPATH)
    if (program === 'cd' && args.length === 1 && /^(?:~?\/|~$|\.\.?(?:\/|$))/.test(verb))
      at = verb.startsWith('~') ? resolve(home, `.${verb.slice(1)}`) : resolve(at, verb)
    else if (PLAIN.test(words.join('\ue000')) && (sure || (set.length === 0 && at === cwd))) {
      const now = JSON.stringify([at, ...set])
      ask ??= now
      if (ask !== now || pushed) return 'unclear'
    } else if (program !== 'git') return 'unclear'
    else if (verb === 'config' && /^user\.(?:name|email)$/i.test(key) && rest.length === 0 && !value?.startsWith('-'))
      set.push(...(value === undefined ? [] : [`${key}=${value}`]))
    // `--output` writes a file, and a push can be told to start a program
    else if (!/^(?:add|status|diff|log|push)$/.test(verb) || args.some((a) => /^--(?:o(?!neline)|e|rec)|::/.test(a)))
      return 'unclear'
    else pushed ||= verb === 'push'
  }
  if (ask === undefined) return undefined
  const [folder, ...given] = JSON.parse(ask) as [string, ...string[]]
  return ident(folder, given, home, talosHome)
}
