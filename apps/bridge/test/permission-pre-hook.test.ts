import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { t } from '@talos-app/testkit'

setDefaultTimeout(t(30_000))

const KIT = resolve(import.meta.dir, '..', '..', '..', 'kit', 'hooks')
const PRE = join(KIT, 'permission-pre.sh')

const SID = '9a7c1e52-0b3d-4f6a-8c21-5d4e3f2a1b00'
const ID = 'toolu_01AAAAAAAAAAAAAAAAAAAAAA'
const OTHER = 'toolu_01BBBBBBBBBBBBBBBBBBBBBB'

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const c of cleanup.splice(0)) c()
})
const tmp = (p: string) => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), p)))
  cleanup.push(() => rmSync(d, { recursive: true, force: true }))
  return d
}

const base = (extra: Record<string, unknown> = {}) => ({
  session_id: SID,
  transcript_path: `/home/alex/.claude/projects/-srv-proj/${SID}.jsonl`,
  cwd: '/srv/proj',
  prompt_id: 'f1d2d2f9-24e7-4d8a-8b3e-aaaaaaaaaaaa',
  permission_mode: 'default',
  ...extra,
})
/** What Claude Code writes for a PreToolUse: base fields, the event, the tool, its input, THEN the id (the order the sh script relies on). */
const preJson = (tool: string, input: unknown, id = ID, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ ...base(extra), hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, tool_use_id: id })
function runPre(home: string, stdin: string) {
  const r = Bun.spawnSync(['sh', PRE], {
    env: { PATH: process.env.PATH ?? '', HOME: '/nonexistent', TALOS_APP_HOME: home },
    stdin: new Blob([stdin]),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  expect(r.exitCode, r.stderr.toString()).toBe(0)
  expect(r.stdout.length + r.stderr.length).toBe(0)
}
const spool = (home: string) => join(home, 'run', 'pretool')
const records = (home: string) =>
  existsSync(spool(home)) ? readdirSync(spool(home)).filter((n) => !n.startsWith('.')) : []
const newHome = () => {
  const home = tmp('pre-')
  mkdirSync(join(home, 'run'), { mode: 0o700 })
  return home
}

const touch = { command: 'touch probe-1' }
function lookup(home: string) {
  const script = `import sys,json
sys.path.insert(0,sys.argv[1])
from _talos_common import pre_lookup
raw=sys.stdin.read()
print(json.dumps(pre_lookup(dict(json.loads(raw),_raw=raw))))`
  const r = Bun.spawnSync(['python3', '-B', '-c', script, KIT], {
    env: { PATH: process.env.PATH ?? '', HOME: '/nonexistent', TALOS_APP_HOME: home },
    stdin: new Blob([
      JSON.stringify({ ...base(), hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: touch }),
    ]),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  expect(r.exitCode, r.stderr.toString()).toBe(0)
  return JSON.parse(r.stdout.toString())
}

test.each([{}, { agent_id: 'A1' }])(
  'the permission hook uses a private empty record only while the matching call is unique (%j)',
  (extra) => {
    const home = newHome()
    runPre(home, preJson('Bash', touch))
    const record = statSync(join(spool(home), records(home)[0] as string))
    expect(record.size).toBe(0)
    expect(record.mode & 0o777).toBe(0o600)
    expect(statSync(spool(home)).mode & 0o777).toBe(0o700)
    expect(lookup(home)).toBe(ID)
    runPre(home, preJson('Bash', touch, OTHER, extra))
    expect(lookup(home)).toBeNull()
  },
)

test('paths in identifiers and symlinks cannot redirect a record', () => {
  const home = newHome()
  runPre(home, preJson('Bash', touch, ID, { session_id: '../../etc' }))
  expect(records(home)).toEqual([])
  const elsewhere = tmp('pre-else-')
  const linked = newHome()
  symlinkSync(elsewhere, spool(linked))
  runPre(linked, preJson('Bash', touch))
  expect(readdirSync(elsewhere)).toEqual([])
})

test('pruning removes only old records, leaving other files alone', () => {
  const home = newHome()
  mkdirSync(spool(home), { mode: 0o700 })
  const name = `1-1.${SID}.-.toolu_gone.${Math.floor(Date.now() / 1000 - 7200)}`
  for (const n of [name, `${name}.bak`]) writeFileSync(join(spool(home), n), '')
  runPre(home, preJson('Bash', touch))
  expect(records(home)).not.toContain(name)
  expect(records(home)).toContain(`${name}.bak`)
})
