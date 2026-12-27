// Global setup of the root vitest run: one temp folder per run (#161, packages/testkit/src/run-tmp.ts), set as TMPDIR before
// any worker starts so the workers and what they spawn inherit it, and removed when the run ends.
import { startRunTmp } from './packages/testkit/src/run-tmp.ts'

export default function setup() {
  const run = startRunTmp('talos-vitest-run-')
  // where a bridge that a test starts keeps what nobody named (apps/bridge/src/test-run.ts), never in the person's own folders
  process.env.TALOS_TEST_RUN = run.dir
  return run.end
}
