import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fakeTool } from './fake-tool'

type Step = { name?: string; run?: string; if?: string; env?: Record<string, string> }
type Workflow = { jobs: Record<string, { 'runs-on'?: unknown; steps: Step[] }> }
const folder = '.github/workflows'
const files = readdirSync(folder).filter((name) => /\.ya?ml$/.test(name))
const workflows = JSON.parse(
  execFileSync(
    'bun',
    [
      '-e',
      'const fs = require("node:fs"); console.log(JSON.stringify(process.argv.slice(1).map((p) => Bun.YAML.parse(fs.readFileSync(p, "utf8")))))',
      ...files.map((name) => join(folder, name)),
    ],
    { encoding: 'utf8' },
  ),
) as Workflow[]

let temp: string
beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), 'runner-disk-'))
})
afterEach(() => rmSync(temp, { recursive: true, force: true }))

const workflowVar = (name: string) => `\${{ vars.${name} }}`
const checkName = 'Check runner disk space'
// Jobs with no disk check: GitHub-hosted runners (their disk is not ours), and the ci-runner jobs that must run on a full disk
// (close has to cancel, inbox has to post alerts, relays and green have to finish, nightly-verdict has to judge the night's lanes:
// a full disk must not turn its verdict into a disk error).
const noCheckJobs = ['close', 'inbox', 'relays', 'green', 'nightly-verdict']
const isHosted = (job: { 'runs-on'?: unknown }) => JSON.stringify(job['runs-on']).includes('ubuntu-latest')
const stepsFor = (file: string, job: string) => workflows[files.indexOf(file)]?.jobs[job]?.steps ?? []
function run(script: string, env: Record<string, string> = {}) {
  return spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${temp}:${process.env.PATH}`, ...env },
  })
}

describe('runner disk floor', () => {
  it('checks every workflow job before checkout or job work, using the same check and settings', () => {
    const check = stepsFor('ci.yml', 'check').find((step) => step.name === checkName)
    expect(check?.env).toEqual({
      CI_DISK_WARN_GB: workflowVar('CI_DISK_WARN_GB'),
      CI_DISK_FAIL_GB: workflowVar('CI_DISK_FAIL_GB'),
    })
    for (const [fileIndex, workflow] of workflows.entries()) {
      for (const [job, { steps, ...rest }] of Object.entries(workflow.jobs)) {
        if (isHosted(rest) || (files[fileIndex] === 'ci-runner.yml' && noCheckJobs.includes(job))) {
          expect(
            steps.some((step) => step.id === 'runner-disk'),
            `${files[fileIndex]} ${job}`,
          ).toBe(false)
          continue
        }
        const index = steps[0]?.name === 'Refuse a fork before fetching anything of it' ? 1 : 0
        expect(steps[index], `${files[fileIndex]} ${job}`).toEqual(check)
        for (const step of steps.slice(index + 1)) {
          if (step.if?.match(/always\(\)|!cancelled\(\)/)) {
            expect(step.if, `${files[fileIndex]} ${job} ${step.name}`).toContain(
              "steps.runner-disk.outcome == 'success'",
            )
          }
        }
      }
    }
  })

  it.each([
    { available: 48_828_125, warn: '', fail: '', status: 0, warning: false },
    { available: 30_000_000, warn: '', fail: '', status: 0, warning: true },
    { available: 9_765_625, warn: '', fail: '', status: 0, warning: true },
    { available: 5_000_000, warn: '', fail: '', status: 1, warning: true },
    { available: 30_000_000, warn: '25', fail: '12', status: 0, warning: false },
    { available: 11_000_000, warn: '25', fail: '12', status: 1, warning: true },
    { available: 60_000_000, winAvailable: 5_000_000, warn: '', fail: '', status: 1, warning: true },
  ])(
    'checks $available free KiB (warning=$warning, status=$status)',
    ({ available, winAvailable, warn, fail, status, warning }) => {
      fakeTool(temp, 'mountpoint', '#!/bin/sh\n[ "$1" = -q ] && [ "$2" = /mnt/c ] && [ -n "$WINDOWS_AVAILABLE" ]\n')
      fakeTool(
        temp,
        'df',
        `#!/bin/sh
[ "$1" = -Pk ] || exit 1
case "$2" in
  "$GITHUB_WORKSPACE") ;;
  /mnt/c) AVAILABLE="$WINDOWS_AVAILABLE" ;;
  *) exit 1 ;;
esac
printf '%s\\n' 'Filesystem 1024-blocks Used Available Capacity Mounted on' "/dev/fake 100000000 1000000 $AVAILABLE 10% $GITHUB_WORKSPACE"
`,
      )
      const summary = join(temp, 'summary')
      writeFileSync(summary, '')
      const step = stepsFor('ci.yml', 'check').find((step) => step.name === checkName)
      expect(step?.run).toBeDefined()
      const result = run(step?.run ?? '', {
        CI_DISK_WARN_GB: warn,
        CI_DISK_FAIL_GB: fail,
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_WORKSPACE: temp,
        AVAILABLE: String(available),
        WINDOWS_AVAILABLE: winAvailable ? String(winAvailable) : '',
      })
      expect(result.status, result.stderr).toBe(status)
      if (warning) {
        const message = result.stdout.split('\n').find((line) => line.startsWith('::warning::'))
        expect(message).toContain('free')
        if (winAvailable) expect(message).toContain('Windows C: drive')
        expect(readFileSync(summary, 'utf8')).toContain(message?.slice('::warning::'.length))
      } else {
        expect(result.stdout).not.toContain('::warning::')
        expect(readFileSync(summary, 'utf8')).toBe('')
      }
      if (status !== 0) expect(result.stderr).toMatch(/^Runner disk check failed: .*free/m)
    },
  )
})

describe('Docker cache cleanup', () => {
  it.each([
    { cap: '', expected: '20GB', builderExit: '0' },
    { cap: '12GB', expected: '12GB', builderExit: '0' },
    { cap: '', expected: '20GB', builderExit: '1' },
  ])(
    'prunes to $expected and attempts dangling image prune (builder exit $builderExit)',
    ({ cap, expected, builderExit }) => {
      fakeTool(
        temp,
        'docker',
        '#!/bin/sh\nprintf "%s\\n" "$*" >> "$DOCKER_LOG"\nif [ "$1" = builder ]; then exit "$BUILDER_EXIT"; fi\n',
      )
      const log = join(temp, 'docker.log')
      for (const [file, job] of [
        ['ci.yml', 'image'],
        ['ci-runner.yml', 'titan'],
      ] as const) {
        const name = `${file} ${job}`
        const step = stepsFor(file, job).find((step) => step.name === 'Prune Docker build cache')
        expect(step?.if, name).toContain('always()')
        expect(step?.env?.CI_DOCKER_CACHE_KEEP, name).toBe(workflowVar('CI_DOCKER_CACHE_KEEP'))
        writeFileSync(log, '')
        const result = run(step?.run ?? '', { CI_DOCKER_CACHE_KEEP: cap, DOCKER_LOG: log, BUILDER_EXIT: builderExit })
        expect(result.status, `${name}: ${result.stderr}`).toBe(0)
        if (builderExit !== '0') expect(result.stdout, name).toContain('::warning::Docker build cache prune failed')
        expect(readFileSync(log, 'utf8').trim().split('\n').slice(-2), name).toEqual([
          `builder prune -af --keep-storage ${expected}`,
          'image prune -f',
        ])
      }
    },
  )

  it('only the CI-owned Linux image jobs prune; the Mac jobs and hosted runners never do', () => {
    const pruners: string[] = []
    for (const [fileIndex, workflow] of workflows.entries())
      for (const [job, { steps, ...rest }] of Object.entries(workflow.jobs))
        if (steps.some((step) => /docker .*prune/.test(step.run ?? ''))) {
          expect(isHosted(rest), `${files[fileIndex]} ${job} is hosted`).toBe(false)
          pruners.push(`${files[fileIndex]} ${job}`)
        }
    expect(pruners.sort()).toEqual(['ci-runner.yml titan', 'ci.yml image'])
  })
})
