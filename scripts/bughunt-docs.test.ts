// Docs-vs-code audit (README.md, docs/SETUP.md, docs/CUSTOMIZE.md, docs/SECURITY.md, docs/THREADS.md).
// Each test asserts that a doc and the source agree, and names the finding of the bug hunt it came from
// (docs/audits/2026-11-10-bughunt-cli-docs.md); the docs were fixed to agree, and these keep them agreeing. Sources are
// read as text so nothing here starts a process or needs the network.
// gate-reads: README.md docs/SETUP.md docs/CUSTOMIZE.md docs/SECURITY.md docs/THREADS.md docs/desktop.md docs/OPTION-C.md .env.example install.sh
// gate-reads: apps/bridge/scripts/install.sh apps/bridge/src/cli-main.ts apps/bridge/src/talos.ts apps/bridge/src/folders/service.ts vitest.config.ts
// gate-reads: apps/web/src/features/agent-config/AgentSettingsSection.tsx apps/web/src/lib/socket-client-owner.ts
// gate-reads: apps/relay/src/index.ts apps/relay/src/version.ts apps/relay/src/env.ts
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (p: string) => readFileSync(join(root, p), 'utf8')
const flat = (s: string) => s.replace(/\s+/g, ' ')

const setup = read('docs/SETUP.md')

describe('docs/SETUP.md against the installer and the CLI', () => {
  // FINDING 1: SETUP.md Step 4 says "`talos-app` never loads the agent folder's `.env` file into that environment". The
  // PATH wrapper keeps that promise with `bun --no-env-file`, but the launch script the root install.sh writes
  // (~/talos-agent/start-talos.sh, the first way Step 4 tells you to start the agent) runs `bun run cli.ts start` without
  // it, so bun loads the .env of the folder it is run in and `start` passes it on to claude.
  it('every launcher the installers write for `talos-app start` keeps the .env out, as Step 4 promises', () => {
    expect(flat(setup)).toContain("never loads the agent folder's `.env` file")
    const wrapper = read('apps/bridge/scripts/install.sh')
      .split('\n')
      .find((l) => l.includes('exec') && l.includes('run $(shq "$BRIDGE_DIR/src/cli.ts")'))
    expect(wrapper).toContain('--no-env-file') // the wrapper does it
    const launch = read('install.sh')
      .split('\n')
      .find((l) => l.includes("printf 'exec bun") && l.includes('start --agent-dir'))
    expect(launch, 'the start-talos.sh line in install.sh').toBeDefined()
    expect(launch).toContain('--no-env-file')
  })
})
