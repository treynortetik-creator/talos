// scripts/lead-check.sh: main's verdict + the lead inbox in one line and an exit code, against a fake gh and a fake inbox
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'lead-check.sh')
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const JOBS = ['check', 'desktop', 'image', 'mobile', 'mod'] // browser is cut (ad-hoc live runs): the five
type Commit = { sha: string; states: Record<string, string>; history?: [string, string][] }
const all = (state: string) => Object.fromEntries(JOBS.map((j) => [j, state]))

/** A box: commits newest first, each with its local-ci states (`history`: its older rows, newest first); an inbox printing `inbox` (exit `inboxRc`). */
function box() {
  const d = mkdtempSync(join(tmpdir(), 'talos-lead-check-'))
  dirs.push(d)
  const bin = join(d, 'bin')
  mkdirSync(bin)
  // gh api [--paginate] <path> --jq <filter>: commits?sha=main lists data/commits by page; commits/<sha>/statuses prints data/<sha>
  // as the jq output; the runs lists print data/runs and data/pushes, the head commits of the dispatched and the push runs
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh
[ -f "${d}/gh-fails" ] && exit 1
[ "$2" = --paginate ] && shift
q() { printf '%s\\n' "$1" | sed -n "s/.*[?&]$2=\\([0-9]*\\).*/\\1/p"; }
case "$2" in
  *commits\\?sha=*)
    size="$(q "$2" per_page)" page="$(q "$2" page)"
    awk -v s="$size" -v p="\${page:-1}" 'NR > (p - 1) * s && NR <= p * s' "${d}/commits" ;;
  */ci-runner.yml/runs*event=workflow_dispatch*) [ ! -f "${d}/runs-fail" ] && cat "${d}/runs" 2>/dev/null || [ ! -f "${d}/runs-fail" ] ;;
  */status*) s="\${2#*/commits/}"; s="\${s%%/status*}"; cat "${d}/st-$s" 2>/dev/null ;;
  */ci-runner.yml/runs*event=push*) [ ! -f "${d}/pushes-fail" ] || exit 1; cat "${d}/pushes" 2>/dev/null || : ;;
  */actions/runs/*) cat "${d}/run-\${2##*/}" 2>/dev/null || exit 1 ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o755 },
  )
  const set = (commits: Commit[], inbox = '', inboxRc = 0) => {
    writeFileSync(join(d, 'commits'), `${commits.map((c) => c.sha).join('\n')}\n`)
    for (const c of commits) {
      const rows = [...Object.entries(c.states), ...(c.history ?? [])].map(([j, s]) => `${j} ${s}`)
      writeFileSync(join(d, `st-${c.sha}`), `${rows.join('\n')}\n`)
    }
    writeFileSync(join(d, 'inbox.sh'), `#!/bin/sh\nprintf '%s' '${inbox}'\nexit ${inboxRc}\n`, { mode: 0o755 })
  }
  const run = () => {
    const r = spawnSync('bash', [SCRIPT], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        TALOS_LEAD_CHECK_HOME: join(d, 'home'),
        LEAD_CHECK_INBOX: `sh '${join(d, 'inbox.sh').replaceAll("'", "'\\''")}'`,
        GH_TOKEN: 't', // the account itself: ci-gh-account.test.ts
      },
    })
    return {
      code: r.status,
      out: r.stdout.trim(),
      err: r.stderr,
      state: () => readFileSync(join(d, 'home', 'state'), 'utf8'),
    }
  }
  return { d, set, run }
}

const A = 'a'.repeat(40)

describe('lead-check.sh', () => {
  it('all five green and an empty inbox: exit 0, one line, written to the state file', () => {
    const b = box()
    b.set([{ sha: A, states: all('success') }])
    const r = b.run()
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/^\S+Z main=green sha=aaaaaaa failing=- inbox=0 new, 0 red$/)
    expect(r.state().trim()).toBe(r.out)
  })

  it('a red job on the newest finished commit: exit 1 once, then 3 while nothing changes', () => {
    const b = box()
    b.set([{ sha: A, states: { ...all('success'), desktop: 'failure', image: 'error' } }])
    const r = b.run()
    expect(r.code).toBe(1)
    expect(r.out).toContain('main=red sha=aaaaaaa failing=desktop,image')
    expect(b.run().code).toBe(3)
  })
})
