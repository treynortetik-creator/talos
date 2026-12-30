// The bridge suite's leak guard (packages/testkit/src/leak-guard.ts): a test FILE that changes process-wide state (cwd, env, clock,
// timers, umask, time zone), or leaves a tmux server of its own running (tmux-owned.ts), fails at that file, naming what leaked.
// bun runs a preload once for the whole process, so preload.ts installs a Bun.plugin that loads each test file with two lines added:
//   - on its FIRST line (no line number moves) an import of this module with a query naming the file: the snapshot, before its imports;
//   - after the last one endOfFile(): the check, as the file's LAST top-level afterAll, when its own restores have run.

import { afterAll } from 'bun:test'
import { dirname, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { plugin } from 'bun'
import { leakMessage, leaksSince, snapshot } from '../../../packages/testkit/src/leak-guard.ts'
import { tmuxLeftovers } from '../../../packages/testkit/src/tmux-owned.ts'

const HERE = fileURLToPath(import.meta.url)
const TEST_DIR = dirname(HERE)
const BRIDGE_DIR = dirname(TEST_DIR)

// Per test file (the query makes a new instance each time); in preload.ts's own copy these two are never used.
const startedAt = snapshot()
const file = new URL(import.meta.url).searchParams.get('f') ?? ''

/** Called by the line the plugin adds after a test file's last line. */
export function endOfFile(): void {
  afterAll(() => {
    const leaks = [...leaksSince(startedAt), ...tmuxLeftovers()]
    if (leaks.length > 0) throw new Error(leakMessage(relative(BRIDGE_DIR, file), leaks))
  })
}

/** Called once by preload.ts. Only this folder's own *.test.ts and *.test.tsx files are rewritten, never node_modules or src. */
export function installLeakGuardPlugin(): void {
  plugin({
    name: 'talos-test-leak-guard',
    setup(build) {
      build.onLoad({ filter: /\.(test|fixture)\.tsx?$/ }, async ({ path }) => {
        const source = await Bun.file(path).text()
        if (!path.startsWith(`${TEST_DIR}/`) || path.includes('/node_modules/')) return undefined // not ours: loaded as it is
        // the query is not a name ending in .test.ts, so the import below is not itself rewritten
        const spec = `${HERE}?f=${encodeURIComponent(path)}&guard=1`
        return {
          contents: `import { endOfFile as __talosLeakGuardEnd } from ${JSON.stringify(spec)}; ${source}\n__talosLeakGuardEnd()\n`,
          loader: path.endsWith('.tsx') ? 'tsx' : 'ts',
        }
      })
    },
  })
}
