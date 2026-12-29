// gate-reads: install.sh kit/* scripts/install-*.sh
import { spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { calls, DESKTOP_JSON, firstInstall, MOD, REPO, run, treeHash } from './root-install-harness.ts'

describe('root install.sh', () => {
  const installed = () => {
    const { sb, first } = firstInstall(['--yes'])
    expect(first.code, first.out).toBe(0)
    return sb
  }

  it(
    'installs the Mac app and a working agent with the Talos plugin',
    () => {
      const sb = installed()
      expect(calls(sb)).toContain('build-app.sh --release')
      expect(calls(sb)).toContain('app-install.sh --no-open --no-quit')
      expect(JSON.parse(readFileSync(join(sb.agent, '.mcp.json'), 'utf8')).mcpServers['talos-app']).toBeTruthy()
      const v = spawnSync('bash', [join(sb.agent, 'scripts', 'verify-install.sh')], {
        encoding: 'utf8',
        env: { PATH: sb.bin, HOME: sb.home },
      })
      expect(v.status, v.stdout).toBe(0)
      // the launch script hands --plugin-dir to claude (the stub records what it was given)
      const start = spawnSync('bash', [join(sb.agent, 'start-talos.sh')], {
        encoding: 'utf8',
        env: { PATH: sb.bin, HOME: sb.home },
      })

      expect(start.status, start.stderr).toBe(0)
      expect(calls(sb).some((c) => c.startsWith('claude') && c.includes(`--plugin-dir ${MOD}`))).toBe(true)
    },
    scaled(180_000),
  )

  it(
    'keeps edits and uses the installed app home and inbox when launched from a fresh shell',
    () => {
      const sb = installed()
      const launch = join(sb.agent, 'start-talos.sh')
      const edited = `${readFileSync(launch, 'utf8')}export ALEX_EXAMPLE_EDIT=1\n`
      writeFileSync(launch, edited)
      const tuned = '# Tuned by Alex Example\nKeep replies short.\n'
      writeFileSync(join(sb.agent, 'CLAUDE.md'), tuned)
      const appHome = join(sb.home, 'other app home')
      const inbox = join(sb.home, "the owner's inbox")
      const homes = { TALOS_APP_HOME: appHome, TALOS_INBOX_ROOT: inbox }

      const r = run(sb, ['--no-app', '--yes'], homes)
      expect(r.code, r.out).toBe(0)
      const baks = readdirSync(sb.agent).filter((f) => f.startsWith('start-talos.sh.bak-'))
      expect(baks.length).toBe(1)
      expect(readFileSync(join(sb.agent, baks[0] as string), 'utf8')).toBe(edited)
      expect(readFileSync(join(sb.agent, 'CLAUDE.md'), 'utf8')).toBe(tuned)

      // Capture the CLI's environment at exec, including spaces and quotes in the paths.
      const bin = join(sb.root, 'probe')
      mkdirSync(bin)
      writeFileSync(join(bin, 'bun'), '#!/bin/sh\nprintf "%s|%s" "$TALOS_APP_HOME" "$TALOS_INBOX_ROOT"\n', {
        mode: 0o755,
      })
      const seen = spawnSync('/bin/bash', [launch], { encoding: 'utf8', env: { HOME: sb.home, PATH: bin } })
      expect(seen.stdout).toBe([appHome, inbox].join('|'))
    },
    scaled(240_000),
  )

  it(
    'moves an agent and its desktop plugin to this clone only with consent',
    () => {
      const sb = installed()
      const old = join(sb.root, 'previous-clone')
      const launch = join(sb.agent, 'start-talos.sh')
      const mcp = join(sb.agent, '.mcp.json')
      const desktop = DESKTOP_JSON(sb)
      mkdirSync(dirname(desktop), { recursive: true })
      const mine = ['--model', 'opus', '--plugin-dir', '/home/alex/my-plugin']
      const cfg = { v: 1, agent_dir: '~/talos-agent', args: [...mine, '--plugin-dir', MOD], env: { FOO: 'bar' } }
      writeFileSync(desktop, JSON.stringify(cfg))
      for (const file of [launch, mcp, desktop]) {
        writeFileSync(file, readFileSync(file, 'utf8').replaceAll(REPO, old))
      }
      const before = treeHash(sb.agent)
      const denied = run(sb, ['--no-app', '--yes'])
      expect(denied.code, denied.out).toBe(10)
      expect(treeHash(sb.agent)).toBe(before)
      expect(readFileSync(desktop, 'utf8')).toContain(old)

      const moved = run(sb, ['--no-app', '--yes', '--repoint'])
      expect(moved.code, moved.out).toBe(0)
      expect(readFileSync(launch, 'utf8')).toContain(REPO)
      expect(readFileSync(mcp, 'utf8')).toContain(join(REPO, 'apps', 'bridge'))
      expect(JSON.parse(readFileSync(desktop, 'utf8'))).toEqual(cfg)
    },
    scaled(240_000),
  )
})
