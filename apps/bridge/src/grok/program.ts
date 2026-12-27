// xAI's program, `grok` (Grok Build): one fixed version from xAI's own server, with the checksum xAI gives for it here in the code, and xAI's
// signature checked. It is fetched only when the owner taps the button (signin.ts), never updates itself (driver.ts), is taken away when nobody
// is signed in any more, and lies in the folder no session may read or write. The person's own `grok` is never used: it may be another version,
// and what asks before it acts has been seen for this one. A new version comes with a new Talos.
//
// The program brings a service along and unpacks it at its first start. That is done here, once, in the lock (fence.ts), so that later
// nothing can change it.
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, lstatSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import { download, FetchFailed } from '../chatgpt/program.ts'
import { runArgv } from '../exec.ts'
import { ensureDir, regularText } from '../fsutil.ts'
import { fenceText, SANDBOX } from '../gemini/fence.ts'
import { real } from '../guards/rules.ts'
import { unused } from '../other-agents/programs.ts'
import { defaultDeps } from '../voice/local-voice.ts'
import { grokHome } from './account.ts'
import { grokFence, serviceIn } from './fence.ts'

/** `bytes`: what is downloaded, packed. `size` and `sha256`: the program itself, as xAI's list has it. */
export type GrokRelease = { version: string; url: string; bytes: number; size: number; sha256: string }

const VERSION = '2.0.25'
const url = (arch: string) => `https://x.ai/cli/unified/agent-host-${VERSION}-macos-${arch}.gz`
const RELEASES: Readonly<Record<string, GrokRelease>> = {
  arm64: {
    version: VERSION,
    url: url('aarch64'),
    bytes: 179_685_491,
    size: 328_801_296,
    sha256: '56a61d1d2a0636ef581fa187f9e1eaf13d707576035c8bfb06453c6737428ad6',
  },
  x64: {
    version: VERSION,
    url: url('x86_64'),
    bytes: 189_896_766,
    size: 341_545_744,
    sha256: 'f446db804e8bf2384a7cdb6d72dbd1c0974f1cdb677ecaf03e68e9eba9c20bc9',
  },
}
export const RELEASE: GrokRelease | undefined = RELEASES[process.arch]

/** The packed file, the program and its service are there together for a moment. */
const NEED_MB = 1_000
/** Signed by xAI for people outside the App Store. */
const XAI = '=anchor apple generic and certificate leaf[subject.OU] = "5Y6N3AJ54S"'

/** Is it xAI's? Tests put a program of their own in its place. */
export const trust = {
  signed: async (path: string): Promise<boolean> =>
    (await runArgv(['/usr/bin/codesign', '--verify', '--strict', '-R', XAI, path], 60_000, { PATH: '/usr/bin:/bin' }))
      .ok,
}

const programsDir = (talosHome: string): string => join(talosHome, 'secrets', 'grok-program')
/** Written last: which program this folder has. */
const RECORD = '.talos-checked'

const isFile = (path: string): boolean => {
  try {
    return lstatSync(path).isFile()
  } catch {
    return false
  }
}

/** Where the program's service lies, beside it. */
export const runtimeOf = (program: string): string => join(dirname(program), 'runtime')

/** Talos's own copy by its real path, or null: there is none that is whole. */
export function findProgram(talosHome: string, r = RELEASE): string | null {
  if (!r) return null
  const program = join(programsDir(talosHome), r.version, 'grok')
  try {
    const whole = regularText(join(dirname(program), RECORD)) === r.sha256 && isFile(program)
    return whole && isFile(serviceIn(runtimeOf(program))?.node ?? '') ? real(program) : null
  } catch {
    return null
  }
}

/** Unpacks the program, and says whether it is the very one xAI's checksum names. It never writes more than that one has. */
async function unpack(packed: string, program: string, r: GrokRelease): Promise<boolean> {
  const hash = createHash('sha256')
  let size = 0
  const count = new Transform({
    transform(chunk: Buffer, _, next) {
      size += chunk.length
      hash.update(chunk)
      next(size > r.size ? new Error('longer than the program') : null, chunk)
    },
  })
  try {
    await pipeline(createReadStream(packed), createGunzip(), count, createWriteStream(program, { mode: 0o700 }))
    return hash.digest('hex') === r.sha256
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOSPC') throw e
    return false
  }
}

/** The program's first start, as xAI's own installer does it, in the lock and with a folder of its own: it unpacks its service and tries it. */
async function settle(program: string, talosHome: string): Promise<boolean> {
  const runtime = runtimeOf(program)
  const [own, folder, tmp] = ['own', 'folder', 'tmp'].map((n) => join(dirname(program), `first-${n}`)) as [
    string,
    string,
    string,
  ]
  for (const d of [runtime, own, folder, tmp]) ensureDir(d)
  const env = { HOME: own, GROK_HOME: own, GROK_AGENT_HOST_RUNTIME_DIR: runtime, TMPDIR: tmp, PATH: '/usr/bin:/bin' }
  const parts = { program, folder, tmp, own, fixed: [program], closed: [grokHome(talosHome)], runtime }
  const run = (args: string[]) => {
    const start = ['/bin/sh', '-c', 'cd "$0" && exec "$@"', folder, SANDBOX, '-p', fenceText(grokFence(parts, true))]
    return runArgv([...start, program, ...args], 120_000, env)
  }
  try {
    // twice: the lock names the service by its place, and the first time it has none yet
    for (const _ of [1, 2]) await run(['agent-host', 'warm'])
    if (!(await run(['--version'])).ok) return false
    return isFile(serviceIn(runtime)?.node ?? '')
  } finally {
    for (const d of [own, folder, tmp]) rmSync(d, { recursive: true, force: true })
  }
}

/** Fetches Talos's own copy. One at a time (signin.ts). An abort rejects, and what came so far is kept for the next try. */
export async function fetchProgram(
  talosHome: string,
  o: { release: GrokRelease; signal: AbortSignal; onBytes: (done: number) => void },
): Promise<void> {
  const { release: r, signal } = o
  if (findProgram(talosHome, r)) return
  ensureDir(programsDir(talosHome))
  const all = real(programsDir(talosHome))
  const free = defaultDeps.freeMb(all)
  if (free < NEED_MB)
    throw new FetchFailed(
      `Your Mac needs ${NEED_MB} MB of free space for this and has ${free} MB. Free some up, then try again.`,
    )
  const packed = join(all, `grok-${r.version}.gz`)
  if (!existsSync(packed)) await download(r, packed, signal, o.onBytes)
  signal.throwIfAborted()
  const dir = join(all, r.version)
  rmSync(dir, { recursive: true, force: true })
  ensureDir(dir)
  const program = join(dir, 'grok')
  try {
    if (!(await unpack(packed, program, r)) || !(await trust.signed(program))) {
      rmSync(packed, { force: true })
      throw new FetchFailed('The download was not what Talos expected, so it was thrown away. Try again.')
    }
    signal.throwIfAborted()
    if (!(await settle(program, talosHome)))
      throw new FetchFailed('The download could not be set up on this Mac. Try again.')
    writeFileSync(join(dir, RECORD), r.sha256, { mode: 0o600 })
    rmSync(packed, { force: true })
  } finally {
    if (!isFile(join(dir, RECORD))) rmSync(dir, { recursive: true, force: true })
  }
  // the version before this one
  for (const n of readdirSync(all))
    if (n !== r.version && /^\d/.test(n) && (await unused(join(all, n))))
      rmSync(join(all, n), { recursive: true, force: true })
}

/** Takes Talos's own copy away, and what came of a download. */
export async function removeProgram(talosHome: string, still: () => boolean): Promise<void> {
  const dir = programsDir(talosHome)
  if (existsSync(dir) && (await unused(real(dir))) && still()) rmSync(dir, { recursive: true, force: true })
}
