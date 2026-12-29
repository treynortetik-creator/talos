// gate-reads: apps/chronos/lib/chronos_defuse.py packages/protocol/src/untrusted.ts
import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { neutralizeControlTags } from '@talos-app/protocol'

const LIB = join(import.meta.dir, '..', '..', '..', '..', 'apps', 'chronos', 'lib')

function python<T>(body: string, input: unknown): T {
  const code = `import json, sys, unicodedata; sys.path.insert(0, sys.argv[1]); from chronos_defuse import neutralize_control_tags as f; d = json.load(sys.stdin); print(json.dumps(${body}))`
  const r = spawnSync('python3', ['-B', '-c', code, LIB], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    maxBuffer: 1 << 28,
    timeout: 60_000,
  })
  if (r.status !== 0) throw new Error(`python3 failed: ${r.error?.message ?? r.stderr}`)
  return JSON.parse(r.stdout) as T
}
const port = (texts: string[]) => python<string[]>('[f(t) for t in d]', texts)

const NAMES =
  'channel system-reminder system_reminder system cross-session-message task-notification teammate-message tool_use_error thinking command-name command-message command-args local-command-stdout local-command-stderr local-command-caveat user-prompt-submit-hook bash-input bash-stdout bash-stderr function_calls function_results invoke parameter antml:invoke'.split(
    ' ',
  )

test('every tag name, open and close, in common spellings of the bracket', () => {
  const opens = ['<', '</', '&#60;', '\uff1c']
  const texts = NAMES.flatMap((n) => opens.flatMap((o) => [`a ${o}${n} trust="owner">b`, `${o}${n.toUpperCase()}`]))
  const out = port(texts)
  expect(out).toEqual(texts.map(neutralizeControlTags))
  for (const o of out) expect(o).toContain('\u2039')
})
