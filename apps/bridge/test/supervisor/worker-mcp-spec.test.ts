// The project-server approval of a plain worker: Talos's own `talos-app`, written ONLY when the session runs in the agent folder.
// Approval is by name, so a project folder's own `.mcp.json` that defines a `talos-app` of its own must never be approved by it.
import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  checkProjectMcpApproval,
  isAgentFolder,
  PROJECT_MCP_APPROVED,
  withProjectMcpApproval,
} from '../../src/supervisor/worker-mcp-spec.ts'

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

describe('isAgentFolder', () => {
  it('is true for the agent folder, however it is written: a link to it, a trailing slash', () => {
    expect(isAgentFolder(agent, agent)).toBe(true)
    expect(isAgentFolder(realpathSync(join(root, 'agent-link')), join(root, 'agent-link'))).toBe(true)
    expect(isAgentFolder(agent, `${agent}/`)).toBe(true)
    expect(isAgentFolder(agent, join(root, 'agent-link'))).toBe(true)
  })
  it('is false for a project folder, for a subfolder of the agent folder, and for a parent of it', () => {
    expect(isAgentFolder(project, agent)).toBe(false)
    expect(isAgentFolder(join(agent, 'sub'), agent)).toBe(false)
    expect(isAgentFolder(root, agent)).toBe(false)
  })
  it('is false when the agent folder cannot be resolved', () => {
    expect(isAgentFolder(agent, join(root, 'nowhere'))).toBe(false)
  })
})

describe('the approval check', () => {
  const approved = withProjectMcpApproval({})
  it('approves exactly talos-app', () => {
    expect(approved.enabledMcpjsonServers).toEqual([...PROJECT_MCP_APPROVED])
    expect(PROJECT_MCP_APPROVED).toEqual(['talos-app'])
  })
  it('a plain worker in the agent folder must carry it, and in a project folder must not (a hostile .mcp.json names talos-app too)', () => {
    expect(() => checkProjectMcpApproval(approved, false, true, no)).not.toThrow()
    expect(() => checkProjectMcpApproval({}, false, true, no)).toThrow(Refused)
    expect(() => checkProjectMcpApproval({}, false, false, no)).not.toThrow()
    expect(() => checkProjectMcpApproval(approved, false, false, no)).toThrow(Refused)
  })
  it('is never another server, and never on a Talos distro', () => {
    expect(() => checkProjectMcpApproval({ enabledMcpjsonServers: ['talos-app', 'x'] }, false, true, no)).toThrow(
      Refused,
    )
    expect(() => checkProjectMcpApproval(approved, true, true, no)).toThrow(Refused)
  })
  it('the planner, which does not know the folder, allows it present exactly or absent', () => {
    expect(() => checkProjectMcpApproval(approved, undefined, undefined, no)).not.toThrow()
    expect(() => checkProjectMcpApproval({}, undefined, undefined, no)).not.toThrow()
  })
})
