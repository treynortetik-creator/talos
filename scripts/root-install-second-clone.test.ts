// The root ./install.sh: a second clone does not hijack an existing agent. Harness: root-install-harness.ts.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { firstInstall, REPO, run, type Sandbox, snapshot, treeHash } from './root-install-harness.ts'

vi.setConfig({ testTimeout: scaled(180_000) })

describe('root install.sh', () => {
  describe('a second clone does not hijack an existing agent', () => {
    const point = (sb: Sandbox) => {
      const mcp = join(sb.agent, '.mcp.json')
      const cfg = JSON.parse(readFileSync(mcp, 'utf8'))
      cfg.mcpServers['talos-app'].args[2] = '/home/alex/old-clone/apps/bridge'
      writeFileSync(mcp, `${JSON.stringify(cfg, null, 2)}\n`)
      const st = join(sb.agent, 'start-talos.sh')
      writeFileSync(st, readFileSync(st, 'utf8').split(REPO).join('/home/alex/old-clone'))
    }
    it('needs your OK (exit 10) without --repoint and names both clones; --repoint moves both files to this one', () => {
      const { sb, first } = firstInstall(['--no-app', '--yes'])
      expect(first.code).toBe(0)
      expect(readFileSync(join(sb.agent, 'start-talos.sh'), 'utf8').split('\n')).toContain(`# talos-clone: ${REPO}`)
      point(sb)
      const before = snapshot(sb.agent)
      const r = run(sb, ['--no-app', '--yes'])
      expect(r.code).toBe(10)
      expect(r.out).toContain('/home/alex/old-clone')
      expect(r.out).toContain(REPO)
      expect(r.out).toContain('--apply --yes')
      expect(snapshot(sb.agent)).toEqual(before)
      const moved = run(sb, ['--no-app', '--yes', '--repoint'])
      expect(moved.code, moved.out).toBe(0)
      expect(readFileSync(join(sb.agent, 'start-talos.sh'), 'utf8')).toContain(`# talos-clone: ${REPO}\n`)
      expect(readFileSync(join(sb.agent, '.mcp.json'), 'utf8')).toContain(join(REPO, 'apps', 'bridge'))
    })

    it('fails closed (exit 10, nothing changed) when it cannot tell which clone a file names; a clone path with a space is read whole', () => {
      const { sb, first } = firstInstall(['--no-app', '--yes'])
      expect(first.code).toBe(0)
      const clone = /^# talos-clone:.*\n/m
      const cases: [string, string, (text: string) => string][] = [
        ['not parsable', '.mcp.json', () => '{ hand edited'],
        ['its clone argument gone', '.mcp.json', () => '{"mcpServers":{"talos-app":{"args":["run","start"]}}}'],
        ['args that are not a list', '.mcp.json', () => '{"mcpServers":{"talos-app":{"args":"x"}}}'],
        ['no clone line', 'start-talos.sh', (t) => t.replace(clone, '')],
        [
          'a path with a space',
          'start-talos.sh',
          (t) => t.replace(clone, '# talos-clone: /home/alex/my clones/talos app\n'),
        ],
      ]
      for (const [name, file, edit] of cases) {
        const at = join(sb.agent, file)
        const was = readFileSync(at, 'utf8')
        writeFileSync(at, edit(was))
        const before = treeHash(sb.agent)
        const r = run(sb, ['--no-app', '--yes'])
        expect(r.code, `${file} ${name}: ${r.out}`).toBe(10)
        expect(r.out).toContain('--apply --yes')
        if (name.includes('space')) expect(r.out).toContain('/home/alex/my clones/talos app')
        expect(treeHash(sb.agent), `${file} ${name}`).toBe(before)
        writeFileSync(at, was)
      }
    })
  })
})
