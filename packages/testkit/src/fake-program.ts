// Fake programs for tests: `fakeProgram(path, text)` is an executable at `path` that runs `text` (a whole file, first line included).
// A Mac checks every new program at its first start, one at a time: 0.2 s on a quiet Mac, seconds in a run that starts thousands, and
// a time limit under test then ends before the fake has begun. So every fake is a link to ONE program that has already started, which
// reads what to do from `<path>-body` beside the link. `$0`, the arguments and stdin are what they would be in a file of its own.
// A test changes a fake by calling this again; writing to the link is refused (the shared program is read-only). A link, not a hard
// link: on a Mac the real path of a hard-linked file can come back as another of its names. Where the code or the test asks for a fake's
// real path, copies it, or reads or sets its date, it would get the shared program: such a test uses `ownProgram`, a file of its own,
// started once before anything is measured.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { basename, dirname, join } from 'node:path'

const started = new Map<string, string>()

/** The line that makes a fake's first start do nothing. */
const FIRST_START = '[ -z "$TALOS_FAKE_FIRST_START" ] || exit 0\n'

function startOnce(file: string): void {
  const r = spawnSync(file, { env: { TALOS_FAKE_FIRST_START: '1' } })
  if (r.status !== 0) throw new Error(`the fake program ${file} does not start: ${r.error ?? r.stderr}`)
}

/** The shared program for `shell`, checked by the Mac before this returns. Beside the run folders, so that all runs use the same one. */
function shared(shell: string): string {
  const known = started.get(shell)
  if (known && existsSync(known)) return known
  let outer = tmpdir()
  while (/^(tbrun|talos-vitest-run)-/.test(basename(outer))) outer = dirname(outer)
  const dir = join(outer, `talos-fake-programs-${userInfo().uid}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const st = lstatSync(dir)
  if (!st.isDirectory() || st.uid !== userInfo().uid || (st.mode & 0o022) !== 0)
    throw new Error(`${dir} is not a folder of our own that only we can write to`)
  const text = `#!${shell}\n${FIRST_START}[ -f "$0-body" ] || { echo "$0: a fake started by its real path: ownProgram" >&2; exit 97; }\n. "$0-body"\n`
  const file = join(dir, `${basename(shell)}-${createHash('sha256').update(text).digest('hex').slice(0, 16)}`)
  if (!existsSync(file)) {
    // beside it, then linked in under its name: a test in another process sees the whole file or none, and the first one stays
    const tmp = `${file}.${process.pid}`
    writeFileSync(tmp, text)
    chmodSync(tmp, 0o555)
    try {
      linkSync(tmp, file)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
    rmSync(tmp)
  }
  startOnce(file)
  started.set(shell, file)
  return file
}

/** An executable at `path` that runs `text`, a whole file with its `#!` line; replaces what is there. Returns `path`. */
export function fakeProgram(path: string, text: string): string {
  const [, interpreter = '/bin/sh'] = /^#!(\S+)[^\n]*\n/.exec(text) ?? []
  const shell = interpreter === '/bin/bash' ? '/bin/bash' : '/bin/sh'
  for (const f of [path, `${path}-body`, `${path}-text`]) rmSync(f, { force: true })
  if (interpreter === '/bin/sh' || interpreter === '/bin/bash') writeFileSync(`${path}-body`, text)
  else {
    const line = text.slice(2, text.indexOf('\n'))
    writeFileSync(`${path}-text`, text)
    writeFileSync(`${path}-body`, `exec ${line} "$0-text" "$@"\n`)
  }
  symlinkSync(shared(shell), path)
  return path
}

/** As `fakeProgram`, for a shell script that must be a file of its own: slower, the Mac checks each one here. */
export function ownProgram(path: string, text: string): string {
  rmSync(path, { force: true })
  writeFileSync(path, text.replace('\n', `\n${FIRST_START}`), { mode: 0o755 })
  startOnce(path)
  return path
}
