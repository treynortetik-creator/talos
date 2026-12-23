// An owner's own Claude Code project often has CLAUDE.md, memory/, hooks/ and scripts/ (#2210). install.sh took those four names for a kit 1.x
// agent, said "is from an older Talos" and, with --apply, replaced the owner's README.md. They count only with a file the kit ships.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import { hasTalosKit } from '../apps/bridge/src/kit-marker.ts'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { mac, REPO, run, type Sandbox, sandbox, treeHash } from './root-install-harness.ts'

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
  return dir
}
const folder = (sb: Sandbox, name: string, files: Record<string, string>) => write(join(sb.root, name), files)

/** What install-old-kit.sh itself answers for a folder. */
function isOldKit(dir: string): boolean {
  const lib = join(REPO, 'scripts', 'install-old-kit.sh')
  const r = spawnSync('bash', ['-c', '. "$1" || exit 9; is_v1_kit "$2"', 'sh', lib, dir], { encoding: 'utf8' })
  expect([0, 1], r.stderr).toContain(r.status)
  return r.status === 0
}

it(
  "an owner's own Claude Code folder (CLAUDE.md, memory/, hooks/, scripts/) is not called an older Talos, and nothing in it changes",
  () => {
    const sb = sandbox()
    write(sb.agent, OWN)
    const before = treeHash(sb.agent)
    const plan = run(sb, ['--no-app', '--yes'], mac)
    const env = { ...mac, TALOS_INSTALL_GATE_CMD: 'true', TALOS_INSTALL_MEMSEARCH_CMD: 'true' }
    const apply = run(sb, ['--no-app', '--apply', '--yes'], env)
    expect.soft(readFileSync(join(sb.agent, 'README.md'), 'utf8')).toBe('MY README\n')
    for (const r of [plan, apply]) {
      expect.soft(r.out).not.toMatch(/from an older Talos|agent from kit 1\.x/)
      expect.soft(r.code, r.out).toBe(1)
      // what to do next: connect it as it is
      expect.soft(r.out).toContain('is not a Talos agent. Nothing was touched.')
      expect.soft(r.out).toContain(`talos-app adopt --agent-dir ${sb.agent}`)
    }
    expect(treeHash(sb.agent)).toBe(before)
  },
  scaled(300_000),
)

it('the four common names need a file only the kit ships; each such file is enough, with no VERSION file', () => {
  const sb = sandbox()
  expect(isOldKit(folder(sb, 'own', OWN))).toBe(false)
  expect(isOldKit(folder(sb, 'own-version', { ...OWN, VERSION: '1.0.0\n' }))).toBe(false)
  // a folder of that name is not the file
  const dir = folder(sb, 'own-dir', OWN)
  mkdirSync(join(dir, 'SETUP-INTERVIEW.md'))
  expect(isOldKit(dir)).toBe(false)
  const kitFiles = ['SETUP-INTERVIEW.md', 'APPLE-NOTES.md', 'hooks/_talos_common.py', 'scripts/talos-jobs.py']
  for (const [i, f] of kitFiles.entries()) {
    expect(existsSync(join(REPO, 'kit', f)), `${f} is a kit file`).toBe(true)
    expect(isOldKit(folder(sb, `kit-${i}`, { ...OWN, [f]: 'x\n' })), f).toBe(true)
  }
  // a stamp means it is installed, not old
  expect(isOldKit(folder(sb, 'stamped', { ...OWN, 'SETUP-INTERVIEW.md': 'x\n', '.talos-version': '2\n' }))).toBe(false)
})

it('an old kit whose hooks/ is a link still counts, so the carry can name the link and refuse', () => {
  const sb = sandbox()
  const dir = folder(sb, 'linked', { ...OWN, 'SETUP-INTERVIEW.md': 'x\n' })
  rmSync(join(dir, 'hooks'), { recursive: true })
  symlinkSync(folder(sb, 'elsewhere', { 'a.py': 'x\n' }), join(dir, 'hooks'))
  expect(isOldKit(dir)).toBe(true)
})

// The rule is written three times outside the Mac app: is_v1_kit, hasTalosKit (start, doctor, adopt) and the bridge installer's --no-kit hint.
it('every mix of the marker files and folders gets the same answer from every copy of the rule', () => {
  const sb = sandbox()
  const KIT_FILES = ['SETUP-INTERVIEW.md', 'APPLE-NOTES.md', 'hooks/_talos_common.py']
  const parts = ['CLAUDE.md', 'VERSION', 'memory/', 'hooks/', 'scripts/', ...KIT_FILES, 'scripts/talos-jobs.py']
  const cases: { dir: string; name: string; kit: boolean }[] = []
  for (let mask = 0; mask < 1 << parts.length; mask++) {
    const picked = parts.filter((_, i) => mask & (1 << i))
    const has = (p: string) => picked.includes(p)
    // a file in hooks/ or scripts/ cannot be there without its folder
    if (picked.some((p) => /^(hooks|scripts)\/./.test(p) && !has(`${p.split('/')[0]}/`))) continue
    const dir = join(sb.root, 'mix', String(mask))
    mkdirSync(dir, { recursive: true })
    for (const p of picked) p.endsWith('/') ? mkdirSync(join(dir, p)) : writeFileSync(join(dir, p), 'x\n')
    const kitFile = KIT_FILES.some(has)
    const full = ['CLAUDE.md', 'memory/', 'hooks/', 'scripts/'].every(has) && (kitFile || has('scripts/talos-jobs.py'))
    const thin = has('VERSION') && has('hooks/') && kitFile
    cases.push({ dir, name: picked.join(' ') || '(empty)', kit: full || thin })
  }
  const bridge = readFileSync(join(REPO, 'apps', 'bridge', 'scripts', 'install.sh'), 'utf8')
  const hint = /^NOKIT=" --no-kit"\n[\s\S]*?(?=^if \[ -z "\$RELAY_URL" \])/m.exec(bridge)?.[0]
  expect(hint, 'the --no-kit lines of apps/bridge/scripts/install.sh').toBeTruthy()
  const script = `set -euo pipefail
. "$1"; shift
no_kit_hint() { ${hint}
}
for AGENT_DIR in "$@"; do
  if is_v1_kit "$AGENT_DIR"; then a=kit; else a=own; fi
  no_kit_hint
  if [ -z "$NOKIT" ]; then b=kit; else b=own; fi
  echo "$a $b"
done`
  const lib = join(REPO, 'scripts', 'install-old-kit.sh')
  const r = spawnSync('bash', ['-c', script, 'sh', lib, ...cases.map((c) => c.dir)], { encoding: 'utf8' })
  expect(r.status, r.stderr).toBe(0)
  const lines = r.stdout.trim().split('\n')
  expect(lines).toHaveLength(cases.length)
  const wrong = cases.flatMap((c, i) => {
    const want = c.kit ? 'kit' : 'own'
    const got = `${lines[i]} ${hasTalosKit(c.dir) ? 'kit' : 'own'}`
    return got === `${want} ${want} ${want}` ? [] : [`${c.name}: ${got}, wanted ${want}`]
  })
  expect(wrong).toEqual([])
})
