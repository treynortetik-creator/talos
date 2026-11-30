// What a download program writes (guards/os-sandbox-mcp-harden.ts): a locked server or headersHelper runs OUTSIDE the sandbox, so `curl -o <file>` or
// `wget -P <folder>` in its words is a write anywhere the owner can write. The path rule only asks where a program is read from, and lets a target
// outside the session's folders through, which is exactly what is wrong here. So a word that writes a file is refused, wherever the file goes,
// unless it writes to the screen (`-`) or nowhere (`/dev/null`).
//
// Judged: curl and wget (by the program's name or the real file's name), in short clusters (`-sO`, `-so file`, `-o<file>`) and long options
// (`--output=<file>`, `--output <file>`, and the shortened spellings both programs accept).
// Also writes: curl's -w/--write-out text, whose `%output{file}` goes to a file (curl 8.3 and later; `-`, `/dev/null` and a text with none are not
// a write, and a `@file` format is refused because the file may hold one); and wget's -e/--execute, which sets wgetrc commands such as
// output_document, dir_prefix and logfile (refused whatever it sets).
// Not judged: any other download program (aria2c, axel, httpie, ...), a `.curlrc` or `.wgetrc` the program reads itself, a config file named
// with -K, and a plain `wget <url>`, which saves into the folder it starts in (`/` for a server, the session's own folder for a headersHelper).

type Spec = {
  /** Short letters that take a file (the rest of the word, else the next word) and write it. */
  valueWrite: string
  /** Short letters that write with no word of their own (`curl -O`, `wget -r`). */
  flagWrite: string
  /** Every short letter that takes a value, so what follows it is not read as more letters. */
  valued: string
  longValue: readonly string[]
  longFlag: readonly string[]
  /** Exact names that begin a writing option's name but do not write. */
  exact: readonly string[]
  /** An option whose value is a text that may name a file to write (`curl -w`). */
  format?: { short: string; long: string }
}

const CURL: Spec = {
  valueWrite: 'oDc',
  flagWrite: 'O',
  valued: 'oDcKHduXAebwTxFmyYzEtrCQPU',
  longValue: [
    'output',
    'output-dir',
    'dump-header',
    'cookie-jar',
    'trace',
    'trace-ascii',
    'stderr',
    'libcurl',
    'etag-save',
    'hsts',
    'alt-svc',
  ],
  longFlag: ['remote-name', 'remote-name-all', 'create-dirs'],
  exact: ['cookie'],
  format: { short: 'w', long: 'write-out' },
}

const WGET: Spec = {
  valueWrite: 'OPoa',
  flagWrite: 'rme',
  valued: 'OPoaeitTwQlARDIXBU',
  longValue: ['output-document', 'directory-prefix', 'output-file', 'append-output', 'save-cookies', 'warc-file'],
  longFlag: ['recursive', 'mirror', 'execute'],
  exact: [],
}

const quiet = (v: string | undefined) => v === '-' || v === '/dev/null'

/** A `-w` text that writes a file: a `%output{file}` (`>>` appends) whose file is not `-` or /dev/null, or a `@file` text, which may hold one. */
function formatWrites(v: string | undefined): boolean {
  if (v === undefined) return false
  if (v.startsWith('@')) return true
  let at = v.indexOf('%output{')
  while (at >= 0) {
    const end = v.indexOf('}', at)
    if (end < 0) return true
    if (!quiet(v.slice(at + '%output{'.length, end).replace(/^>>/, ''))) return true
    at = v.indexOf('%output{', end)
  }
  return false
}

/** What these arguments write when the program is curl or wget: a plain line, or null. `names`: the command's name and its real file's name. */
export function downloadProblem(names: readonly string[], args: readonly string[]): string | null {
  const spec = names.some((n) => n === 'curl') ? CURL : names.some((n) => n === 'wget' || n === 'wget2') ? WGET : null
  if (!spec) return null
  const why = 'its command writes a file it fetches (an output flag)'
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string
    if (a === '--') break
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      const n = a.slice(2, eq < 0 ? undefined : eq)
      const hit = (list: readonly string[]) =>
        list.includes(n) || (n.length >= 3 && !spec.exact.includes(n) && list.some((l) => l.startsWith(n)))
      if (hit(spec.longFlag)) return why
      if (
        spec.format &&
        n.length >= 3 &&
        spec.format.long.startsWith(n) &&
        formatWrites(eq >= 0 ? a.slice(eq + 1) : args[i + 1])
      )
        return why
      if (hit(spec.longValue) && !quiet(eq >= 0 ? a.slice(eq + 1) : args[i + 1])) return why
      continue
    }
    if (!a.startsWith('-') || a === '-') continue
    for (let k = 1; k < a.length; k++) {
      const l = a[k] as string
      if (spec.flagWrite.includes(l)) return why
      if (spec.format?.short === l) {
        if (formatWrites(a.length > k + 1 ? a.slice(k + 1) : args[i + 1])) return why
        break
      }
      if (spec.valueWrite.includes(l)) {
        if (!quiet(a.length > k + 1 ? a.slice(k + 1) : args[i + 1])) return why
        break
      }
      if (spec.valued.includes(l)) break
    }
  }
  return null
}
