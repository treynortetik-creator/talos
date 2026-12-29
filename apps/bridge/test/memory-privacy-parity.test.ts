// The bridge's note-privacy rule (src/memory/note-privacy.ts) is a port of the kit's (kit/hooks/_talos_noteprivacy.py): a note
// one of them hides and the other shows is a private note leaking. Both judge every shared case of
// kit/scripts/tests/test_note_privacy_*, the kit with and without PyYAML.
import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { judgeNote } from '../src/memory/note-privacy.ts'

const CASES = `
import sys, json
sys.path.insert(0, sys.argv[1])
from test_note_privacy_failclosed import rule, block
import test_note_privacy_failclosed_allowlist as A, test_note_privacy_failclosed_status as S
import test_note_privacy_failclosed_round2 as R, test_note_privacy_flowforms as F, test_note_privacy_oddforms as O
notes = [raw for raw in A.corpus()]
notes += [block("title: a", *lines) for lines in A.PROBES.values()]
for table in (S.REPEATED, S.LIST_OR_MAPPING, S.NEXT_LINE_PRIVATE, S.ORDINARY, S.PRIVATE_CASES, F.PRIVATE, F.ORDINARY, O.PRIVATE, O.ORDINARY):
    notes += table.values()
# the kit's own table test leaves the OUT_OF_SCOPE rows out (a PyYAML-only reading), so this does too
notes += ["---\\n" + body + "\\n---\\nbody\\n" for name, body, _ in R.P if name not in R.OUT_OF_SCOPE]
notes = [n.decode("utf-8") if isinstance(n, bytes) else n for n in notes]
rules = [rule(False)]
try:
    rules.append(rule(True))
except Exception:
    pass  # this python has no PyYAML: the line reader is what the kit would run here
print(json.dumps([[n, [r.is_private(r.fields_from_text(n)) for r in rules]] for n in notes]))
`

test(
  'the bridge and the kit hide and show the same notes of the shared cases',
  () => {
    const tests = join(import.meta.dir, '..', '..', '..', 'kit', 'scripts', 'tests')
    const run = spawnSync('python3', ['-c', CASES, tests], {
      encoding: 'utf8',
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
      maxBuffer: 32 * 1024 * 1024,
      timeout: t(60_000),
    })
    expect(run.status, run.stderr).toBe(0)
    const cases = JSON.parse(run.stdout) as Array<[string, boolean[]]>
    expect(cases.length).toBeGreaterThan(400)
    const apart = cases.filter(([note, kit]) => kit.some((hidden) => hidden !== judgeNote(Buffer.from(note)).hidden))
    expect(apart.map(([note]) => note)).toEqual([])
  },
  t(90_000),
)
