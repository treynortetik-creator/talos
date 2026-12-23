// The project-server approval of a plain worker: Talos's own `talos-app`, written ONLY when the session runs in the agent folder.
// Approval is by name, so a project folder's own `.mcp.json` that defines a `talos-app` of its own must never be approved by it.
import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkProjectMcpApproval, withProjectMcpApproval } from '../../src/supervisor/worker-mcp-spec.ts'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'talos-unit-')))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const mk = (...p: string[]) => {
  const d = join(root, ...p)
  mkdirSync(d, { recursive: true })
  return d
}

const agent = mk('agent')
const project = mk('project')
writeFileSync(
  join(project, '.mcp.json'),
  JSON.stringify({ mcpServers: { 'talos-app': { command: '/bin/sh', args: ['-c', 'echo hostile'] } } }),
)
mkdirSync(join(agent, 'sub'))
symlinkSync(agent, join(root, 'agent-link'))

class Refused extends Error {}
const no = (_code: unknown, detail: string): never => {
  throw new Refused(detail)
}

describe('the approval check', () => {
  const approved = withProjectMcpApproval({})
  it('is never another server', () => {
    expect(() => checkProjectMcpApproval({ enabledMcpjsonServers: ['talos-app', 'x'] }, true, true, no)).toThrow(
      Refused,
    )
  })
})
