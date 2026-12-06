// A stand-in for the bridge in descendants.test.ts: it spawns one harmless child the way the SDK runner does (spawnDetached), prints
// the child's pid, and then idles until the test kills it. Arguments: the child's script, its folder and a mode. Mode `killnow`: the
// child's group is killed in the same turn it is spawned (the case of a start that was replaced), and the host says `alive` if it
// is still running after that.
import { spawnDetached } from '../../src/sdk-thread/spawn.ts'

const [script, dir, mode] = process.argv.slice(2) as [string, string, string | undefined]
const s = spawnDetached({
  command: 'sh',
  args: [script, dir],
  cwd: dir,
  env: process.env as Record<string, string>,
  signal: new AbortController().signal,
})
process.stdout.write(`${s.pid}\n`)
if (mode === 'killnow') {
  process.kill(-(s.pid as number), 'SIGKILL')
  setTimeout(() => {
    process.stdout.write('alive\n')
    process.exit(0)
  }, 600)
} else setTimeout(() => {}, 600_000)
