// Ported from t3code apps/server/src/provider/CodexInstallation.ts, commit e783df70 (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
// The Codex program ChatGPT runs in: the person's own when its version is one we tested, else Talos's copy. The copy is one fixed version from
// OpenAI's package on the public npm registry, with its checksum here in the code. It is fetched only when the owner taps the button
// (signin.ts), never updated by itself, taken away when nobody is signed in any more, and lies in the folder no session may read or write, so none can put another program in its place.
// Kept from T3: checksum before anything is unpacked, a folder of its own that gets its name only when it is whole, the package's own list
// checked against what we expect. Left out: other systems, looking for newer versions.
import { createHash, randomUUID } from 'node:crypto'
import {
  createReadStream,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { resolveOnPath } from '../claude-path.ts'
import { runArgv } from '../exec.ts'
import { ensureDir } from '../fsutil.ts'
import { unused } from '../other-agents/programs.ts'
import { SignInFailed } from '../other-agents/way.ts'
import { olderVersion } from '../sdk-thread/checks.ts'
import { defaultDeps } from '../voice/local-voice.ts'

/** The first Codex that has today's models, and the first that nobody tested with Talos. */
const FIRST = '0.177.3'
const UNTESTED = '0.180.0'
const fits = (version: string): boolean => !olderVersion(version, FIRST) && olderVersion(version, UNTESTED)

export type CodexRelease = { version: string; target: string; url: string; sha512: string; bytes: number }

const VERSION = '0.179.0'
const packageUrl = (arch: string) => `https://registry.npmjs.org/@openai/codex/-/codex-${VERSION}-darwin-${arch}.tgz`
const RELEASES: Readonly<Record<string, CodexRelease>> = {
  arm64: {
    version: VERSION,
    target: 'aarch64-apple-darwin',
    url: packageUrl('arm64'),
    sha512: 'JOzMa/uSwC1HH4qnyNtWF9Mr5cwjF1ZEyC+JlahIja13aBw8K1rEKdSJhYSUddG2aprUwlaIPHAtjs8QSQjnMg==',
    bytes: 146_070_789,
  },
  x64: {
    version: VERSION,
    target: 'x86_64-apple-darwin',
    url: packageUrl('x64'),
    sha512: 'k0UcN5+YNcOD7MsRSP8mhhKRid82/rRrsIRgEmxRv2rm6pek7rOQVFe7uwWyCLpQPQt+H2xpKC+u1oYSHaNSkQ==',
    bytes: 157_476_698,
  },
}
export const RELEASE: CodexRelease | undefined = RELEASES[process.arch]

/** The package and what it unpacks to are there together for a moment. */
const NEED_MB = 700
/** So long without a byte: the download is given up, and goes on from there at the next tap. */
const SILENCE_MS = 60_000

const programsDir = (talosHome: string): string => join(talosHome, 'secrets', 'chatgpt-program')
const versionDir = (talosHome: string, r: CodexRelease): string => join(programsDir(talosHome), r.version)
/** Written last: which package this folder came from. */
const RECORD = '.talos-checked'

const isProgram = (path: string): boolean => {
  try {
    const st = lstatSync(path)
    return st.isFile() && st.size > 0 && (st.mode & 0o111) !== 0
  } catch {
    return false
  }
}
const textOf = (path: string): string => {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

/** Talos's own copy, when it is whole and from the package named here. */
function ownCopy(talosHome: string, release: CodexRelease | undefined): string | null {
  if (!release) return null
  const dir = versionDir(talosHome, release)
  const command = join(dir, 'bin', 'codex')
  return textOf(join(dir, RECORD)) === release.sha512 && isProgram(command) ? command : null
}

/** The program to run, or null: there is none that fits. `env`: the login shell's. */
export async function findProgram(
  env: Record<string, string>,
  talosHome: string,
  release = RELEASE,
): Promise<string | null> {
  const theirs = resolveOnPath('codex', env)
  if (theirs) {
    const said = await runArgv([theirs, '--version'], 15_000, env)
    const version = said.ok ? /\b\d+\.\d+\.\d+\S*/.exec(said.stdout)?.[0] : undefined
    if (version && fits(version)) return theirs
  }
  return ownCopy(talosHome, release)
}

/** Why the program did not come, in one sentence for the person. */
export class FetchFailed extends SignInFailed {}

async function sha512Of(file: string): Promise<string> {
  const h = createHash('sha512')
  for await (const c of createReadStream(file)) h.update(c as Buffer)
  return h.digest('base64')
}

/** Downloads to `file`, going on where an earlier try stopped; ends when nothing comes any more, or more than the package has. */
export async function download(
  r: { url: string; bytes: number },
  file: string,
  signal: AbortSignal,
  onBytes: (done: number) => void,
) {
  const silent = new AbortController()
  const hush = () => setTimeout(() => silent.abort(), SILENCE_MS)
  let timer = hush()
  try {
    await defaultDeps.fetchFile(r.url, file, {
      signal: AbortSignal.any([signal, silent.signal]),
      onBytes: (done) => {
        clearTimeout(timer)
        timer = hush()
        if (done > r.bytes) throw new Error('longer than the package')
        onBytes(done)
      },
    })
  } catch (e) {
    signal.throwIfAborted()
    if ((e as NodeJS.ErrnoException).code === 'ENOSPC') {
      rmSync(`${file}.part`, { force: true })
      throw new FetchFailed('Your Mac has no room left for the download. Free some up, then try again.')
    }
    throw new FetchFailed('The download stopped. Check your internet connection, then try again.')
  } finally {
    clearTimeout(timer)
  }
}

/** Is the unpacked folder the package we expect, and does its program start? */
async function whole(dir: string, r: CodexRelease): Promise<boolean> {
  let said: { version?: unknown; target?: unknown; entrypoint?: unknown }
  try {
    said = JSON.parse(textOf(join(dir, 'codex-package.json'))) ?? {}
  } catch {
    return false
  }
  if (said.version !== r.version || said.target !== r.target || said.entrypoint !== 'bin/codex') return false
  if (!['bin/codex', 'bin/codex-code-mode-host', 'codex-path/rg'].every((p) => isProgram(join(dir, p)))) return false
  const started = await runArgv([join(dir, 'bin', 'codex'), '--version'], 60_000, {
    PATH: '/usr/bin:/bin',
    CODEX_HOME: dir,
  })
  return started.ok && started.stdout.includes(r.version)
}

/** Fetches Talos's own copy. One at a time (signin.ts). An abort rejects, and what came so far is kept for the next try. */
export async function fetchProgram(
  talosHome: string,
  o: { release: CodexRelease; signal: AbortSignal; onBytes: (done: number) => void },
): Promise<void> {
  const { release: r, signal } = o
  if (ownCopy(talosHome, r)) return
  const dir = programsDir(talosHome)
  ensureDir(dir)
  for (const left of readdirSync(dir))
    if (left.startsWith('.new-')) rmSync(join(dir, left), { recursive: true, force: true })
  const free = defaultDeps.freeMb(dir)
  if (free < NEED_MB)
    throw new FetchFailed(
      `Your Mac needs ${NEED_MB} MB of free space for this and has ${free} MB. Free some up, then try again.`,
    )
  const file = join(dir, `codex-${r.version}.tgz`)
  if (!existsSync(file)) await download(r, file, signal, o.onBytes)
  if ((await sha512Of(file)) !== r.sha512) {
    rmSync(file, { force: true })
    throw new FetchFailed('The download was not what Talos expected, so it was thrown away. Try again.')
  }
  signal.throwIfAborted()
  const fresh = join(dir, `.new-${randomUUID()}`)
  try {
    ensureDir(fresh)
    const inside = `package/vendor/${r.target}`
    const unpacked = await runArgv(
      ['/usr/bin/tar', '-xzf', file, '-C', fresh, '--strip-components', '3', inside],
      300_000,
    )
    if (!unpacked.ok || !(await whole(fresh, r)))
      throw new FetchFailed('The download could not be set up on this Mac. Try again.')
    signal.throwIfAborted()
    writeFileSync(join(fresh, RECORD), r.sha512, { mode: 0o600 })
    rmSync(versionDir(talosHome, r), { recursive: true, force: true })
    renameSync(fresh, versionDir(talosHome, r))
    rmSync(file, { force: true })
  } finally {
    rmSync(fresh, { recursive: true, force: true })
  }
}

/** Takes Talos's own copy away, and what came of a download. The person's own Codex lies elsewhere. */
export async function removeProgram(talosHome: string, still: () => boolean): Promise<void> {
  const dir = programsDir(talosHome)
  if (existsSync(dir) && (await unused(dir)) && still()) rmSync(dir, { recursive: true, force: true })
}
