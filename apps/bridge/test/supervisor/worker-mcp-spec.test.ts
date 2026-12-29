// The project-server approval of a plain worker: Talos's own `talos-app`, written ONLY when the session runs in the agent folder.
// Approval is by name, so a project folder's own `.mcp.json` that defines a `talos-app` of its own must never be approved by it.
import { describe, expect, it } from 'bun:test'
import { checkProjectMcpApproval } from '../../src/supervisor/worker-mcp-spec.ts'

class Refused extends Error {}
const no = (_code: unknown, detail: string): never => {
  throw new Refused(detail)
}

describe('the approval check', () => {
  it('is never another server', () => {
    expect(() => checkProjectMcpApproval({ enabledMcpjsonServers: ['talos-app', 'x'] }, true, true, no)).toThrow(
      Refused,
    )
  })
})
