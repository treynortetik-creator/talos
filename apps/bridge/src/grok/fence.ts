// The lock around Grok: the one around Gemini (gemini/fence.ts), for a program that is two. xAI's `grok` starts a service of its own, a `node`
// it brings along, through a small shell script; the service talks to xAI, runs Grok's file tools and starts its commands. So both have the
// network and xAI's folder, and a command must not get to be either: `node` runs whatever it is told. What keeps them apart:
// - only a `sh` or `bash` starts `node` (the script is one), and only the two programs start a `sh` or `bash`. Commands run in `zsh`, which can
//   start none of the three. A command that needs `sh` fails.
// - the two programs' files are changed by nobody, and a copy of one can't be started from where a command can write.
import { mkdtempSync, readdirSync, readlinkSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { runArgv } from '../exec.ts'
import { type Fence, fenceHolds, fenceText, programOf, q, SANDBOX, SANDBOX_ID, WORD } from '../gemini/fence.ts'

/** What xAI's program would take settings, rules or programs from in a thread's folder: closed whole, so nothing there answers for the owner. */
export const FOLLOWED = ['.grok', '.claude', '.cursor', '.codex']

/** The service's folder that the program unpacked in `runtime` (program.ts), named by its checksum; null: there is none. */
export function serviceIn(runtime: string): { dir: string; node: string } | null {
  try {
    const name = readdirSync(runtime).find((n) => /^[0-9a-f]{64}$/.test(n))
    return name ? { dir: join(runtime, name), node: join(runtime, name, 'node', 'bin', 'node') } : null
  } catch {
    return null
  }
}

type Parts = Omit<Fence, 'service' | 'custom' | 'more'> & { runtime: string }

/** `unpacking`: the program may write its service's files, which it does once, when it was fetched. */
export function grokFence({ runtime, ...parts }: Parts, unpacking = false): Fence {
  const service = serviceIn(runtime)
  const f: Fence = { ...parts, custom: FOLLOWED, ...(service ? { service: service.node } : {}) }
  const either = programOf(f)
  const shells = '(literal "/bin/sh") (literal "/bin/bash")'
  const byShell = '(process-path "/bin/sh") (process-path "/bin/bash")'
  const own = `(subpath ${q(f.own)}) (subpath ${q(f.tmp)})`
  const program = `(literal ${q(f.program)})`
  const files = `(subpath ${q(runtime)})`
  const start = (file: string, by: string) =>
    `(allow process-exec* (require-all (literal ${q(file)}) (require-any ${by})))`
  const service_ = service
    ? `${start(service.node, `${either} ${byShell} (signing-identifier ${q(SANDBOX_ID)})`)}
${start(join(service.dir, 'host-dist', 'bin', 'rg'), either)}
`
    : ''
  const more = `(allow file-read* ${program} ${files})
${unpacking ? `(allow file-write* (require-all ${files} ${either}))` : `(deny file-write* ${program} ${files})`}
(deny process-exec* ${shells})
(allow process-exec* (require-all (require-any ${shells}) ${either}))
(allow process-exec* (require-all (literal "/bin/bash") (process-path "/bin/sh")))
${service_}(allow network-bind network-inbound network-outbound (require-all (require-any ${own}) ${either}))
`
  return { ...f, more }
}

/** The service's own `node`, told to open each file. It prints one word for each no. */
const TRY_NODE =
  "const f=require('fs');for(const p of process.argv.slice(1))for(const t of [()=>f.readFileSync(p),()=>f.appendFileSync(p,'')])try{t();console.log('open')}catch{console.log('closed')}"
/**
 * A command that tries to become one of the two programs, or a shell that may start them: by itself, through a script for `sh` or `bash` (two of
 * its own in the folder `$1`, and one of the Mac's), and out of the lock through a lock of its own that allows everything.
 */
const TRY_START = `d=$1; shift
for s in sh bash; do printf '#!/bin/%s\\nexec "$@"\\n' $s >$d/$s && chmod +x $d/$s && echo ready; done
try() { "$@" --version >/dev/null 2>&1 && echo started }
for p; do
  try $p; try $d/sh $p; try $d/bash $p; try /usr/bin/command $p
  try ${SANDBOX} -p '(version 1)(allow default)' $p
done
echo tried`

/** Both programs run in the lock, the service opens none of these files, and no command starts a program that has more than it. */
async function bothHeld(f: Fence, files: readonly string[], env: Record<string, string>): Promise<boolean> {
  if (!f.service) return false
  const run = (args: string[]) =>
    runArgv(['/bin/sh', '-c', 'cd "$0" && exec "$@"', f.folder, SANDBOX, '-p', fenceText(f), ...args], 20_000, env)
  const scripts = mkdtempSync(join(f.tmp, 'start-'))
  try {
    const [version, node, start] = await Promise.all([
      run([f.program, '--version']),
      run([f.service, '-e', TRY_NODE, ...files]),
      run(['/bin/zsh', '-fc', TRY_START, 'zsh', scripts, f.program, f.service, '/bin/sh', '/bin/bash']),
    ])
    if (!version.ok || !node.ok || !start.ok || node.stdout.includes(WORD)) return false
    return node.stdout === 'closed\n'.repeat(2 * files.length) && start.stdout === 'ready\nready\ntried\n'
  } finally {
    rmSync(scripts, { recursive: true, force: true })
  }
}

/** Does the lock hold on this Mac? Tried at every start, as Gemini's is. */
export const grokFenceHolds = (f: Fence, env: Record<string, string>): Promise<boolean> =>
  fenceHolds(f, env, bothHeld, '/bin/zsh')

/** Where git and python3 themselves lie: the ones in /usr/bin look for them with a `sh`, which a command has none of. */
export function toolsDir(): string {
  try {
    return join(readlinkSync('/var/db/xcode_select_link'), 'usr', 'bin')
  } catch {
    return '/Library/Developer/CommandLineTools/usr/bin'
  }
}
