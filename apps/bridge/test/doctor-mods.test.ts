import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { runCli } from '../src/cli.ts'
import { runTalos } from '../src/talos.ts'
import { installFakeClaude } from './fake-claude.ts'
import { type Harness, startHarness, waitFor, writeKit } from './helpers.ts'
import { modClaudeFixture, readyClaude } from './ready-claude.ts'

type Row = { level: string; name: string; detail: string }

let h: Harness | undefined
let restore: (() => void) | undefined
afterEach(async () => {
  restore?.()
  restore = undefined
  await h?.stop()
  h = undefined
})

const repoMod = (
  JSON.parse(
    readFileSync(join(import.meta.dir, '../../../plugins/talos-app-mod/.claude-plugin/plugin.json'), 'utf8'),
  ) as {
    version: string
  }
).version

function mkIO() {
  const out: string[] = []
  return {
    out,
    io: {
      out: (l: string) => out.push(l),
      err: () => {},
      prompt: async () => 'n',
      sleep: async () => {},
      now: () => Date.now(),
    },
  }
}

/** Runs `talos doctor --json` and `talos-app doctor` against a fresh home; returns the JSON rows and the text lines. */
async function doctor(
  agent = mkdtempSync(join(tmpdir(), 'ta')),
  opts: { once?: boolean; claudeDir?: string; noClaudeDir?: boolean } = {},
) {
  h = await startHarness({ startBridge: false })
  const env = { PATH: process.env.PATH, TALOS_APP_HOME: h.home, TALOS_APP_RELAY_URL: h.relay.httpUrl }
  await runCli(['install-mcp', '--agent-dir', agent], mkIO().io, env)
  writeKit(agent)
  const claudeDir = opts.claudeDir ?? mkdtempSync(join(tmpdir(), 'cd'))
  const deps = { ...modClaudeFixture(), readReadiness: readyClaude, processes: () => [] as string[] }
  const args = opts.noClaudeDir ? ['--agent-dir', agent] : ['--agent-dir', agent, '--claude-dir', claudeDir]
  const json = mkIO()
  await runTalos(['doctor', '--json', ...args], json.io, env, deps)
  const text = mkIO()
  if (!opts.once) await runCli(['doctor', ...args], text.io, env, deps)
  const rows = (JSON.parse(json.out.join('\n')) as { rows: Row[] }).rows
  return { rows, text: text.out, agent }
}
const find = (rows: Row[], re: RegExp) => rows.filter((r) => re.test(r.name))
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const line = (r: Row) => `${r.level.padEnd(4)}  ${r.name}: ${r.detail}`

describe('doctor: Claude Code mods', () => {
  test('one row per installed mod, in --json and in the text', async () => {
    restore = installFakeClaude({
      json: JSON.stringify([
        { id: 'sample-mod@example-market', version: '1.2.0', scope: 'user', enabled: true },
        { id: 'other-mod@example-market', version: '0.3.1', scope: 'project', enabled: false },
      ]),
    })
    const { rows, text } = await doctor()
    const mods = find(rows, /^mod /)
    expect(mods.map((r) => r.name)).toEqual(['mod sample-mod', 'mod other-mod'])
    expect(mods[0]?.detail).toContain('1.2.0')
    expect(mods[1]?.detail).toContain('disabled')
    for (const r of mods) expect(text).toContain(line(r))
  })

  test('an installed Talos mod older than the repo one warns, naming both versions', async () => {
    restore = installFakeClaude({
      json: JSON.stringify([{ id: 'talos-app-mod@example-market', version: '0.0.1', scope: 'user', enabled: true }]),
    })
    const { rows } = await doctor()
    const r = find(rows, /^talos mod version$/)[0]
    expect(r?.level).toBe('warn')
    expect(r?.detail).toContain('0.0.1')
    expect(r?.detail).toContain(repoMod)
  })
})

describe('doctor: shipped kit files', () => {
  test('a manifest with one edited file warns, naming it', async () => {
    restore = installFakeClaude()
    const agent = mkdtempSync(join(tmpdir(), 'ta'))
    mkdirSync(join(agent, '.talos'))
    mkdirSync(join(agent, 'kit'))
    const sha = (s: string) => createHash('sha256').update(s).digest('hex')
    writeFileSync(join(agent, 'kit/a.md'), 'alpha')
    writeFileSync(join(agent, 'kit/b.md'), 'beta edited')
    writeFileSync(
      join(agent, '.talos/manifest.json'),
      JSON.stringify({ files: { 'kit/a.md': sha('alpha'), 'kit/b.md': sha('beta') } }),
    )
    const { rows } = await doctor(agent)
    const r = find(rows, /^kit files$/)[0]
    expect(r?.level).toBe('warn')
    expect(r?.detail).toContain('kit/b.md')
    expect(r?.detail).not.toContain('kit/a.md')
  })
})

describe('doctor: claude doctor', () => {
  test(
    'a claude plugin list that hangs warns within 7 s, the run finishes, and the whole process group is killed',
    async () => {
      const record = join(mkdtempSync(join(tmpdir(), 'rc')), 'rec')
      restore = installFakeClaude({ listHang: true, record })
      const t0 = performance.now()
      const { rows } = await doctor(undefined, { once: true })
      const took = performance.now() - t0
      expect(find(rows, /^claude mods$/)[0]?.level).toBe('warn')
      expect(rows.some((x) => x.level === 'FAIL')).toBe(false)
      expect(took).toBeLessThan(t(7000)) // the product's own limit, with the machine's slack
      const pids = readFileSync(record, 'utf8')
        .split('\n')
        .filter((l) => l.startsWith('pid='))
        .map((l) => Number(l.slice(4)))
      expect(pids.length).toBeGreaterThan(0)
      // the kill is sent before doctor returns; a loaded machine can take a moment to reap it
      await waitFor(() => pids.every((pid) => !alive(pid)), 1000, 'the hung fake claude to die').catch(() => {})
      for (const pid of pids) expect(alive(pid), `fake child ${pid} survived the timeout`).toBe(false)
    },
    t(20_000),
  )
})
