// An owner's own Claude Code project often has CLAUDE.md, memory/, hooks/ and scripts/ (#2210). install.sh took those four names for a kit 1.x
// agent, said "is from an older Talos" and, with --apply, replaced the owner's README.md. They count only with a file the kit ships.
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { mac, run, sandbox, treeHash } from './root-install-harness.ts'

/** The four common names, and nothing of Talos. */
const OWN = {
  'CLAUDE.md': '# My project\n',
  'README.md': 'MY README\n',
  'memory/a.md': 'note\n',
  'hooks/mine.py': 'print(1)\n',
  'scripts/mine.sh': 'echo\n',
  '.claude/settings.json': '{"permissions":{"allow":["Bash(ls:*)"]}}',
}

const write = (dir: string, files: Record<string, string>) => {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true })
    writeFileSync(join(dir, f), text)
  }
}

it(
  "an owner's own Claude Code folder (CLAUDE.md, memory/, hooks/, scripts/) is not called an older Talos, and nothing in it changes",
  () => {
    const sb = sandbox()
    write(sb.agent, OWN)
    const before = treeHash(sb.agent)
    const env = { ...mac, TALOS_INSTALL_GATE_CMD: 'true', TALOS_INSTALL_MEMSEARCH_CMD: 'true' }
    const apply = run(sb, ['--no-app', '--apply', '--yes'], env)
    expect(apply.code, apply.out).toBe(1)
    expect(treeHash(sb.agent)).toBe(before)
  },
  scaled(300_000),
)
