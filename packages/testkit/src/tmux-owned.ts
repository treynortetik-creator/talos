// The private tmux servers a test run owns. A tmux server leaves its starter's process group, so no time limit or group kill reaches
// it, and a run that is killed runs no afterEach: 20 `tmux -L talos-test-*` servers were found alive 17-20 h after their tests. So
// every socket name a test uses comes from here, and two things follow:
//   - one watcher per test process, in a session of its own, reads the names from a pipe. The pipe closes when the process ends,
//     however it ends (SIGKILL too), and the watcher then ends exactly those servers.
//   - the leak guard calls tmuxLeftovers() when a test file ends: a server still up fails that file, by name, and is ended.
// Only names this process was given are ever signalled, never a pattern, and never one outside the test and sandbox prefixes.
import { type ChildProcessByStdio, spawn, spawnSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import type { Writable } from 'node:stream'
import { tmuxTestPrefix } from './tmux-prefix.ts'

interface Owned {
  sockets: Set<string>
  watcher?: ChildProcessByStdio<Writable, null, null>
}

// on globalThis: bun's leak guard preload and a test file may each hold their own instance of this module
const KEY = Symbol.for('talos.testkit.tmux-owned')
const state = (): Owned => {
  const g = globalThis as { [KEY]?: Owned }
  g[KEY] ??= { sockets: new Set() }
  return g[KEY]
}

// A server lives under /tmp/tmux-<uid>, or under TMUX_TMPDIR when its starter had one: both are tried.
const WATCHER = `
list=""
while read -r s; do list="$list $s"; done
for s in $list; do
  tmux -L "$s" kill-server 2>/dev/null
  env -u TMUX_TMPDIR tmux -L "$s" kill-server 2>/dev/null
  rm -f "/tmp/tmux-$(id -u)/$s"
done
`

/** Marks `socket` as this run's own, before its server is made. Returns it. */
export function ownTmuxSocket(socket: string): string {
  const test = socket.startsWith(`${tmuxTestPrefix()}-`) || socket.startsWith('talos-sandbox-')
  if (!test || !/^[A-Za-z0-9_-]+$/.test(socket))
    throw new Error(`not a test tmux socket name: ${JSON.stringify(socket)}`)
  const s = state()
  if (s.sockets.has(socket)) return socket
  if (!s.watcher) {
    const w = spawn('/bin/sh', ['-c', WATCHER], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] })
    w.on('error', () => {})
    w.unref()
    ;(w.stdin as unknown as { unref?: () => void }).unref?.()
    s.watcher = w
  }
  s.watcher.stdin.write(`${socket}\n`)
  s.sockets.add(socket)
  return socket
}

/** A private socket name for a test, `<test prefix>-<suffix>`, owned by this run. */
export const testTmuxSocket = (suffix: string): string => ownTmuxSocket(`${tmuxTestPrefix()}-${suffix}`)

const tmuxEnvs = (): NodeJS.ProcessEnv[] => {
  const { TMUX_TMPDIR, ...bare } = process.env
  return TMUX_TMPDIR === undefined ? [bare] : [process.env, bare]
}

/** One line per owned server that is still up; each is ended here, and every name is then forgotten (the watcher keeps its list). */
export function tmuxLeftovers(): string[] {
  const s = state()
  const left: string[] = []
  const file = (dir: string, socket: string) => `${dir}/tmux-${process.getuid?.() ?? 0}/${socket}`
  for (const socket of s.sockets) {
    for (const env of tmuxEnvs()) {
      // no socket file, no server: most names are looked at without starting anything
      if (!existsSync(file(env.TMUX_TMPDIR || '/tmp', socket))) continue
      const tmux = (cmd: string) => spawnSync('tmux', ['-L', socket, cmd], { env, timeout: 10_000, stdio: 'ignore' })
      if (tmux('list-sessions').status !== 0) continue
      tmux('kill-server')
      rmSync(file(env.TMUX_TMPDIR || '/tmp', socket), { force: true })
      left.push(`tmux server left running on -L ${socket} (kill it in afterEach/afterAll)`)
    }
  }
  s.sockets.clear()
  return left
}
