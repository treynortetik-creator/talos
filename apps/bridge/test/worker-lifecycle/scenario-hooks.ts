// The hooks every scenario file of the lifecycle registers, and the two folders some scenarios use: call useScenarioHooks() once at the
// top of the file. Each scenario's effects are compared with its golden trace afterwards (trace.ts), its temp homes and sealed kit
// releases are removed, and the python trust rules are put back.
import { afterAll, afterEach, beforeEach } from 'bun:test'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PYTHON_RULES } from '../../src/supervisor/worker-hook.ts'
import { cleanupReleases } from '../supervisor/kit-release-fixture.ts'
import { cleanupHomes } from './harness.ts'
import { checkTraces, discardTraces, flushTraces } from './trace.ts'

/** No managed settings: the ceiling never reads the machine's own (managedDir is required in production code). */
export const NO_MANAGED = join(tmpdir(), 'talos-test-no-managed-settings')

/** Folders a scenario made itself: removed after each test. */
export const dirs: string[] = []

export function useScenarioHooks(): void {
  // The stand-in python3 files these tests build in temp folders are this user's own: the two trust rules (the system's folder
  // first, nothing the session's user could change) are off here and back after each test; worker-hook.test.ts tests them.
  const savedPythonRules = { ...PYTHON_RULES }
  beforeEach(() => Object.assign(PYTHON_RULES, { preferredDir: null, trustedOwner: process.getuid?.() ?? 0 }))
  afterEach(() => Object.assign(PYTHON_RULES, savedPythonRules))
  // the sealed kit releases this file made: writable again and removed (kit-release-fixture.ts)
  afterAll(cleanupReleases)
  // every scenario's effects are compared with its golden trace (trace.ts), made from the old engine before it moved. A recorder
  // made before the scenario started is not the scenario's: another file's harness that never discarded its own (bun runs every
  // file in one process) would otherwise turn this scenario's one lifecycle into two, and its golden name into "#1".
  beforeEach(discardTraces)
  afterEach(checkTraces)
  afterEach(cleanupHomes)
  afterAll(flushTraces)
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })
}
