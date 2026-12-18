// #2057 privacy review R2-1: the kit hook applies the memory browser's denylist when it is about to point at a note. The two lists are
// kept equal here: the same three lists, and the same answer for every name in a table (the plain names, the edge of each rule, and
// spellings a case-folding disk would merge). Invented names only.
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { DENY_EXACT, DENY_PREFIX, DENY_SUFFIX, segmentDenied } from '../src/memory/deny.ts'

const KIT_HOOKS = join(dirname(import.meta.dir), '..', '..', 'kit', 'hooks')

const NAMES = [
  'notes.md',
  'ada-quill.md',
  'venv',
  'Venv',
  'VENV',
  'ＶＥＮＶ',
  'venv2',
  'my-venv',
  'node_modules',
  'Node_Modules',
  '__pycache__',
  '.mcp.json',
  'mcp.json',
  '.git',
  '.talos-private',
  '.hid',
  'a.pem',
  'A.PEM',
  'k.key',
  'x.p12',
  'x.db',
  'x.DB',
  'x.env',
  'prod.env',
  'x.kdbx',
  'keyfile',
  'pemfile.md',
  'id_rsa',
  'id_rsa.pub',
  'ID_RSA',
  'id_ed25519',
  'id_ed25519.pub',
  'id_dsa',
  'credentials',
  'credentials-x.md',
  'Credentials.json',
  'my-credentials.md',
  'login.keychain',
  'login.keychain-db',
  'a.sqlite',
  'a.sqlite3',
  'a.SQLITE-wal',
  'sqlite.md',
  'settings.json',
  'settings.local.json',
  'Settings.JSON',
  'settings.md',
  'my-settings.json',
  'ſettings.json',
  'ｓｅｔｔｉｎｇｓ.json',
  'café.md',
  'straße.md',
]

describe('the kit hook denylist equals the memory browser one (R2-1)', () => {
  const py = (code: string, arg: string) =>
    spawnSync('python3', ['-I', '-c', code, KIT_HOOKS, arg], {
      encoding: 'utf8',
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    })

  test('the three lists are the same', () => {
    const r = py(
      'import sys, json; sys.path.insert(0, sys.argv[1]); import _talos_noteprivacy as P; print(json.dumps([list(P.DENY_EXACT), list(P.DENY_SUFFIX), list(P.DENY_PREFIX)]))',
      '',
    )
    expect(r.status).toBe(0)
    const [exact, suffix, prefix] = JSON.parse(r.stdout) as string[][]
    expect([...(exact as string[])].sort()).toEqual([...DENY_EXACT].sort())
    expect([...(suffix as string[])].sort()).toEqual([...DENY_SUFFIX].sort())
    expect([...(prefix as string[])].sort()).toEqual([...DENY_PREFIX].sort())
  })

  test('every name in the table, and every list entry in two spellings, gets the same answer', () => {
    const names = [
      ...NAMES,
      ...DENY_EXACT,
      ...DENY_EXACT.map((x) => `${x}.md`),
      ...DENY_SUFFIX.map((x) => `a${x}`),
      ...DENY_SUFFIX.map((x) => `a${x}x`),
      ...DENY_PREFIX.map((x) => `${x}z`),
      ...DENY_PREFIX.map((x) => `z${x}`),
    ]
    // stdin carries the table (names may hold characters a command line would mangle)
    const r2 = spawnSync(
      'python3',
      [
        '-I',
        '-c',
        'import sys, json; sys.path.insert(0, sys.argv[1]); import _talos_noteprivacy as P; print(json.dumps({n: P.segment_denied(n) for n in json.loads(sys.stdin.read())}))',
        KIT_HOOKS,
      ],
      { input: JSON.stringify(names), encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } },
    )
    expect(r2.status).toBe(0)
    const theirs = JSON.parse(r2.stdout) as Record<string, boolean>
    const mine = Object.fromEntries(names.map((n) => [n, segmentDenied(n)]))
    expect(theirs).toEqual(mine)
    expect(Object.values(mine).some(Boolean) && Object.values(mine).some((v) => !v)).toBe(true)
  })

  test('a path is denied when any segment is (path_denied)', () => {
    const paths = [
      'wiki/people/ada.md',
      'wiki/venv/x.md',
      'wiki/credentials-x.md',
      'wiki/.hid/x.md',
      'a/b/settings.json',
      'a/b/c.md',
    ]
    const r = spawnSync(
      'python3',
      [
        '-I',
        '-c',
        'import sys, json; sys.path.insert(0, sys.argv[1]); import _talos_noteprivacy as P; print(json.dumps({n: P.path_denied(n) for n in json.loads(sys.stdin.read())}))',
        KIT_HOOKS,
      ],
      { input: JSON.stringify(paths), encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } },
    )
    expect(r.status).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({
      'wiki/people/ada.md': false,
      'wiki/venv/x.md': true,
      'wiki/credentials-x.md': true,
      'wiki/.hid/x.md': true,
      'a/b/settings.json': true,
      'a/b/c.md': false,
    })
  })
})
