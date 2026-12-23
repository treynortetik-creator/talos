// The bridge's name index keeps out exactly the notes the kit's builder keeps out (issue 2057, review): the kit's own corpora of ordinary
// notes (400 generated, 100 by hand, every .md file of the kit) must all stay in, and every fx2047 case (kit/scripts/tests/test_note_privacy_*)
// must come out the same way, with and without PyYAML on the kit's side. No note is hidden that the kit shows, and none shown that it hides.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { noteHidden } from '../src/memory/index-build.ts'

const KIT = join(import.meta.dir, '..', '..', '..', 'kit')
// the corpus dump and two kit builds run in beforeAll and take longer than bun's 5 s default on a busy machine
setDefaultTimeout(t(30_000))
let tmp = ''
let wiki = ''
let names: Record<string, string> = {} // file -> where the note came from
const kitIncluded: Record<string, Set<string>> = {}

const DUMP = `
import os, sys, json
tests, wiki, kit = sys.argv[1:4]
sys.path.insert(0, tests)
import test_note_privacy_failclosed_allowlist as A
import test_note_privacy_failclosed_status as S
import test_note_privacy_failclosed_round2 as R
import test_note_privacy_flowforms as F
import test_note_privacy_oddforms as O
out = {}
def put(src, raw):
    n = "c%04d.md" % len(out)
    with open(os.path.join(wiki, n), "wb") as fh:
        fh.write(raw if isinstance(raw, bytes) else raw.encode("utf-8"))
    out[n] = src
for i, raw in enumerate(A.corpus()):
    put("generated-%d" % i, raw)
with open(os.path.join(tests, "ordinary_notes_100.txt"), encoding="utf-8") as fh:
    hand = fh.read().strip().split("\\n%%\\n")[:100]
for i, fm in enumerate(hand):
    t = "---\\n" + fm + "\\n---\\n\\n# Heading\\n\\nSome body text. Another line.\\n"
    put("hand-%d" % i, t.replace("\\n", "\\r\\n") if i % 7 == 3 else t)
for dp, dns, fns in os.walk(kit):
    dns[:] = sorted(d for d in dns if d not in ("node_modules", ".git", "__pycache__"))
    for f in sorted(fns):
        if f.endswith(".md"):
            with open(os.path.join(dp, f), "rb") as fh:
                put("kit:" + os.path.relpath(os.path.join(dp, f), kit), fh.read())
for tbl in (S.REPEATED, S.LIST_OR_MAPPING, S.NEXT_LINE_PRIVATE, S.ORDINARY, S.PRIVATE_CASES):
    for k, t in sorted(tbl.items()):
        put("status:" + k, t)
for k, lines in sorted(A.PROBES.items()):
    put("probe:" + k, S.block("title: a", *lines))
for n, b, e in R.P:
    if n in R.OUT_OF_SCOPE:
        continue                      # the kit's own table test leaves these two out (a PyYAML-only reading), so do we
    put("round2:" + n, "---\\n" + b + "\\n---\\nbody\\n")
    put("round2-err:" + n, "---\\n" + b + "\\noops: a: b\\n---\\nbody\\n")
for tbl in (F.PRIVATE, F.ORDINARY):
    for k, t in sorted(tbl.items()):
        put("flowform:" + k, t)
for k, t in sorted(O.PRIVATE.items()):
    put("oddform-private:" + k, t)
for k, t in sorted(O.ORDINARY.items()):
    put("oddform-ordinary:" + k, t)
json.dump(out, sys.stdout)
`

const BUILD = `
import sys, runpy
if sys.argv[1] == "noyaml":
    sys.modules["yaml"] = None
script, wiki, out = sys.argv[2:5]
sys.argv = ["wiki-gazetteer.py", "--wiki", wiki, "--repo", wiki, "--out", out, "--quiet"]
runpy.run_path(script, run_name="__main__")
`

beforeAll(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'privacy-parity-')))
  wiki = join(tmp, 'wiki')
  mkdirSync(wiki)
  const env = {
    ...process.env,
    PYTHONDONTWRITEBYTECODE: '1',
    CLAUDE_PROJECT_DIR: tmp,
    XDG_STATE_HOME: join(tmp, 'state'),
  }
  const dump = spawnSync('python3', ['-I', '-c', DUMP, join(KIT, 'scripts', 'tests'), wiki, KIT], {
    encoding: 'utf8',
    env,
  })
  if (dump.status !== 0) throw new Error(`corpus dump failed: ${dump.stderr}`)
  names = JSON.parse(dump.stdout)
  for (const mode of ['yaml', 'noyaml']) {
    const out = join(tmp, `${mode}.json`)
    const r = spawnSync('python3', ['-c', BUILD, mode, join(KIT, 'scripts', 'wiki-gazetteer.py'), wiki, out], {
      encoding: 'utf8',
      env,
    })
    if (r.status !== 0) throw new Error(`kit builder (${mode}) failed: ${r.stderr}`)
    kitIncluded[mode] = new Set(
      (JSON.parse(readFileSync(out, 'utf8')) as { notes: Array<{ p: string }> }).notes.map((n) => n.p),
    )
  }
}, t(120_000))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

const mine = () => new Set(readdirSync(wiki).filter((f) => !noteHidden(readFileSync(join(wiki, f)))))
const diff = (a: Set<string>, b: Set<string>) =>
  [...a]
    .filter((x) => !b.has(x))
    .map((f) => names[f] ?? f)
    .sort()

describe('the bridge index and the kit builder keep out the same notes', () => {
  test('no ordinary note of the kit corpora is hidden: 0 of 400, 0 of 100, 0 of the kit files', () => {
    const hidden = Object.entries(names).filter(
      ([f, s]) => /^(generated-|hand-|kit:)/.test(s) && noteHidden(readFileSync(join(wiki, f))),
    )
    expect(hidden.map(([, s]) => s)).toEqual([])
  })
  for (const mode of ['yaml', 'noyaml']) {
    test(`nothing the kit shows is hidden (kit run ${mode === 'yaml' ? 'with' : 'without'} PyYAML)`, () => {
      expect(diff(kitIncluded[mode] as Set<string>, mine())).toEqual([])
    })
    test(`nothing the kit hides is shown (kit run ${mode === 'yaml' ? 'with' : 'without'} PyYAML): an unreadable mark stays hidden`, () => {
      expect(diff(mine(), kitIncluded[mode] as Set<string>)).toEqual([])
    })
  }
})

describe('the forms a person, an editor or an agent plausibly writes', () => {
  const verdict = (name: string) => {
    const f = Object.entries(names).find(([, s]) => s === `flowform:${name}`)?.[0] as string
    return noteHidden(readFileSync(join(wiki, f)))
  }
  for (const name of [
    'tags-flow-pair',
    'flow-pair-spaced',
    'flow-pair-quoted-key',
    'flow-status',
    'flow-in-other-key',
    'flow-in-aliases',
    'flow-list-item',
    'after-vtab',
    'after-nel',
    'nested-flow',
  ])
    test(`hidden: ${name}`, () => expect(verdict(name)).toBe(true))
  for (const name of ['aliases-flow', 'aliases-list', 'tags-with-the-word', 'flow-false', 'plain', 'false-mark'])
    test(`listed: ${name}`, () => expect(verdict(name)).toBe(false))
})

// The table names are read when the file is collected (not in beforeAll), so every note gets its own registered test.
const ODD = JSON.parse(
  spawnSync(
    'python3',
    [
      '-I',
      '-c',
      "import sys, json; sys.path.insert(0, sys.argv[1]); import test_note_privacy_oddforms as O; print(json.dumps({'private': sorted(O.PRIVATE), 'ordinary': sorted(O.ORDINARY)}))",
      join(KIT, 'scripts', 'tests'),
    ],
    { encoding: 'utf8' },
  ).stdout,
) as { private: string[]; ordinary: string[] }

describe('#2049: quotes over several lines, plain private marks, a mark after the header', () => {
  const raw = (prefix: string, name: string) => {
    const f = Object.entries(names).find(([, s]) => s === `${prefix}${name}`)?.[0]
    if (!f) throw new Error(`no note for ${prefix}${name}`)
    return readFileSync(join(wiki, f))
  }
  for (const name of ODD.private)
    test(`hidden: ${name}`, () => expect(noteHidden(raw('oddform-private:', name))).toBe(true))
  for (const name of ODD.ordinary)
    test(`listed: ${name}`, () => expect(noteHidden(raw('oddform-ordinary:', name))).toBe(false))
})
