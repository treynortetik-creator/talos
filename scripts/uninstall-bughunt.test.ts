// Same sandbox as root-install.test.ts: a temp HOME, a private PATH of real tools plus stubs, TALOS_INSTALL_OS=Darwin.
// mac-list: it drives the installers as a Mac (TALOS_INSTALL_OS=Darwin), so CI's Macs run it too.
// gate-reads: kit/* scripts/check-no-personal.sh
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { fakeTool } from './fake-tool'
import { mac, REPO, type Sandbox, sandbox, which } from './root-install-harness.ts'

const KIT = join(REPO, 'kit')
const STUB_CHRONOS = join(KIT, 'scripts', 'fixtures', 'fake-chronos')

function sh(sb: Sandbox, argv: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) {
  const r = spawnSync(argv[0] as string, argv.slice(1), {
    encoding: 'utf8',
    cwd: opts.cwd ?? REPO,
    input: '',
    env: { PATH: sb.bin, HOME: sb.home, GIT_CONFIG_GLOBAL: '/dev/null', ...mac, ...opts.env },
  })
  return { code: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout }
}

describe('kit/uninstall.sh', () => {
  const uninstall = (sb: Sandbox, args: string[], cwd?: string) =>
    sh(sb, ['bash', join(KIT, 'uninstall.sh'), ...args], { cwd })

  it('declining the --purge-chronos question leaves everything as it was', () => {
    const sb = sandbox()
    // what an install with Chronos leaves outside the agent folder
    const before: Record<string, string> = {
      '.config/chronos/config.json': '{"jobs_file":"~/.config/chronos/jobs.json"}\n',
      '.config/chronos/jobs.json': '[{"id":"talos-morning-brief","enabled":true}]\n',
      '.config/talos/agent-dir': `${sb.agent}\n`,
      '.config/talos/chronos-dir': `${STUB_CHRONOS}\n`,
      '.chronos/state/ran-talos-morning-brief-2026-11-10': '',
    }
    for (const [f, text] of Object.entries(before)) {
      mkdirSync(dirname(join(sb.home, f)), { recursive: true })
      writeFileSync(join(sb.home, f), text)
    }
    const r = uninstall(sb, ['--purge-chronos']) // stdin is empty: the question gets no "purge"
    expect(r.code).toBe(1)
    for (const [f, text] of Object.entries(before)) expect(readFileSync(join(sb.home, f), 'utf8'), f).toBe(text)
  })

  it('an uninstall whose job removal failed does not exit 0', () => {
    const sb = sandbox()
    const chronos = join(sb.home, '.config', 'chronos')
    mkdirSync(chronos, { recursive: true })
    writeFileSync(join(chronos, 'config.json'), '{"jobs_file":"~/.config/chronos/jobs.json"}\n')
    writeFileSync(join(chronos, 'jobs.json'), '[{"id":"talos-morning-brief"\n')
    const r = uninstall(sb, ['--agent-dir', sb.agent])
    expect(r.code, r.out).not.toBe(0)
  })
})

// A grep error fails the scan closed, but "no match" is not one. BSD xargs (a Mac) passes any exit 1-125 on as 1, so the
// exit cannot tell them apart there: a clean scan must still say ok, and grep's stderr is what fails it.
it('the privacy scan fails closed on unreadable files and invalid rules with BSD xargs', () => {
  const sb = sandbox()
  const realX = which('xargs') as string
  const scripts = join(sb.root, 'scripts') // the scan beside a public list of one rule: the committed 15 cost most of a run
  mkdirSync(scripts)
  copyFileSync(join(REPO, 'scripts', 'check-no-personal.sh'), join(scripts, 'check-no-personal.sh'))
  writeFileSync(join(scripts, 'denylist.generic.txt'), '.\t-\tzq-nothing-holds-this\n')
  fakeTool(sb.bin, 'xargs', `#!/bin/sh\n"${realX}" "$@"; rc=$?; [ $rc -ge 1 ] && [ $rc -le 125 ] && exit 1; exit $rc\n`)
  const scan = join(sb.root, 'scan')
  mkdirSync(scan)
  writeFileSync(join(scan, 'a.txt'), 'nothing personal here\n')
  const rules = join(sb.root, 'rules.txt')
  writeFileSync(rules, '.*\t-\tcall me on 555\n')
  const run = () =>
    sh(sb, ['bash', join(scripts, 'check-no-personal.sh'), scan], {
      cwd: scan,
      env: { CHECK_NO_GIT: '1', CHECK_EXTRA_RULES: rules },
    })
  const clean = run()
  expect(clean.code, clean.out).toBe(0)
  if (process.getuid?.() !== 0) {
    writeFileSync(join(scan, 'b.txt'), 'x\n')
    chmodSync(join(scan, 'b.txt'), 0o000)
    const blind = run()
    chmodSync(join(scan, 'b.txt'), 0o644)
    expect(blind.code, blind.out).toBe(2)
  }
  writeFileSync(rules, '.*\t-\t(555 0100|\\(555\\) 0100\n') // an unbalanced "(": grep -E refuses it
  expect(run().code).not.toBe(0)
})
