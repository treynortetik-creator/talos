// The bridge suite's leak guard (packages/testkit/src/leak-guard.ts): a test FILE that changes process-wide state (cwd, env, clock,
// timers, umask, time zone), or leaves a tmux server of its own running (tmux-owned.ts), and does not put it back fails, at that file, naming what leaked.
//
// bun runs a preload once for the whole process, so a top-level beforeAll/afterAll there is one hook for every file, not one per
// file. So preload.ts calls installLeakGuardPlugin(): a Bun.plugin that loads each file of this folder as its own source with
//   - one import added in front on its FIRST line (so no line number moves): this very module, with a query naming the file. bun
//     keeps one module instance per specifier, so the module's top level runs once per test file, before everything the file
//     imports, and takes the snapshot there;
//   - one line added after the last one: endOfFile(), which registers the check as the file's LAST top-level afterAll. bun runs
//     afterAll hooks in the order they were registered, so the file's own restores have run when the check looks.
// Error lines in a test file are the file's own: only line 1 gets a longer line.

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
