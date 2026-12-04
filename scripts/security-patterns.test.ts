// The security-guidance plugin's project rules (.claude/security-patterns.json). The plugin
// matches each rule with Python's `re` against an edit's text, so the rules are compiled and tried here with python3, not JS.
// gate-reads: .claude/security-patterns.json
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')
const PATTERNS = join(root, '.claude/security-patterns.json')

/** Whether each rule covers each repo path, with the plugin's own test: fnmatch on the full path ("*" crosses "/"). */
function covers(paths: string[]): Record<string, boolean[]> {
  const py = `import fnmatch, json, sys
rules = json.load(open(sys.argv[1]))["patterns"]
paths = ["/repo/" + p for p in json.loads(sys.stdin.read())]
def on(r, p):
    inc, exc = r.get("paths") or ["*"], r.get("exclude_paths") or []
    return any(fnmatch.fnmatch(p, g) for g in inc) and not any(fnmatch.fnmatch(p, g) for g in exc)
print(json.dumps({r["rule_name"]: [on(r, p) for p in paths] for r in rules}))`
  const r = spawnSync('python3', ['-I', '-c', py, PATTERNS], { input: JSON.stringify(paths), encoding: 'utf8' })
  expect(r.status, r.stderr).toBe(0)
  return JSON.parse(r.stdout)
}

/** Each rule's Python match against each sample: { rule: [bool per sample] }. */
function matches(samples: string[]): Record<string, boolean[]> {
  const py = `import json, re, sys
rules = json.load(open(sys.argv[1]))["patterns"]
samples = json.loads(sys.stdin.read())
print(json.dumps({r["rule_name"]: [bool(re.search(r["regex"], s)) for s in samples] for r in rules}))`
  const r = spawnSync('python3', ['-I', '-c', py, PATTERNS], { input: JSON.stringify(samples), encoding: 'utf8' })
  expect(r.status, r.stderr).toBe(0)
  return JSON.parse(r.stdout)
}

describe('security-guidance rules', () => {
  it('every rule has the fields the plugin reads, a reminder under 1 KB and a regex Python compiles', () => {
    const rules = JSON.parse(readFileSync(PATTERNS, 'utf8')).patterns as Record<string, unknown>[]
    expect(rules.length).toBeGreaterThan(0)
    for (const r of rules) {
      expect(typeof r.rule_name).toBe('string')
      expect(typeof r.regex).toBe('string')
      expect(Buffer.byteLength(r.reminder as string)).toBeLessThan(1024)
    }
    expect(Object.keys(matches(['x']))).toHaveLength(rules.length)
  })

  it('a real home path is flagged; the placeholders the personal check allows (alex, you, user, name, example) are not', () => {
    // the real name is built here, so this file holds no literal one (the personal check would refuse it)
    const real = `/Users/${'jo'}${'hn'}/x`
    const ok = ['/Users/alex/x', '/Users/you', '/Users/user/x', '/Users/name/x', '/Users/example/x', '/Users/<name>/x']
    expect(matches([real, ...ok]).mac_home_path).toEqual([true, ...ok.map(() => false)])
  })

  it('approval words are flagged in approval code', () => {
    expect(
      matches([
        'approveCard(id)',
        'const decision = x',
        'alwaysAllow',
        'stepUp()',
        'canApprove(r)',
        'onDecision',
        'render(list)',
      ]).approval_binds_what_was_shown,
    ).toEqual([true, true, true, true, true, true, false])
  })

  it('the approval rule covers the approval code (bridge, web, relay, desktop, phone, kit hooks) and not the rest', () => {
    const approval = [
      'apps/bridge/src/permission/ask-rules.ts',
      'apps/bridge/src/always-allow.ts',
      'apps/bridge/src/apps/approval.ts',
      'apps/bridge/src/supervisor/launch-approval.ts',
      'apps/web/src/features/cards/pushApprove.ts',
      'apps/web/src/features/settings/AlwaysAllowedSection.tsx',
      'apps/web/src/lib/approvalOpen.ts',
      'apps/relay/src/core/term.ts',
      'apps/relay/src/auth/core.ts',
      'apps/desktop/Sources/TalosDesktopCore/CompanionTray.swift',
      'apps/mobile/ios/TalosPushCore/Sources/TalosPushCore/ApproveHandoff.swift',
      'apps/mobile/ios/TalosPushCore/Sources/TalosPushCore/QuickActRun.swift',
      'packages/protocol/src/always-allow.ts',
      'kit/hooks/thread-state.py',
    ]
    const other = ['apps/web/src/main.tsx', 'apps/bridge/src/config.ts', 'docs/CI-LOCAL.md']
    for (const f of [...approval, ...other]) expect(existsSync(join(root, f)), f).toBe(true)
    const got = covers([...approval, ...other])
    expect(got.approval_binds_what_was_shown).toEqual([...approval.map(() => true), ...other.map(() => false)])
    expect(got.mac_home_path.every(Boolean)).toBe(true)
  })
})
