import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { WorkerPlanRequest } from '@talos-app/protocol'
import { fsProbe } from '../../../src/supervisor/worker-policy.ts'
import { buildWorkerSpec } from '../../../src/supervisor/worker-spec.ts'

export function plan(home: string, r: WorkerPlanRequest) {
  const mcp = join(home, 'worker-mcp.json')
  writeFileSync(mcp, JSON.stringify({ mcpServers: { 'talos-app': { command: 'talos-app', args: ['mcp'] } } }))
  const realProbe = fsProbe.stat
  fsProbe.stat = () => null // a Mac's temp folder folds case; plan as Linux does (as options.test.ts does)
  let spec: ReturnType<typeof buildWorkerSpec>
  try {
    spec = buildWorkerSpec({
      ...r,
      threadId: r.thread.id,
      talosHome: home,
      agentDir: r.thread.cwd,
      cwd: null,
      parentCwd: null,
      claudePath: '/usr/bin/claude',
      permissionHook: { script: join(home, 'hook.py'), python: '/usr/bin/python3' },
      permissionFlag: null,
      preamble: null,
      mcpConfigPath: mcp,
      model: 'inherit',
      effort: null,
      main: { permissionArgs: [], defaultMode: null, mcpServers: [], denyRules: [] },
    })
  } finally {
    fsProbe.stat = realProbe
  }
  const path = spec.args[spec.args.indexOf('--settings') + 1]!
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, spec.settingsJSON)
  return {
    launch: { session: 't-trip', argv: [spec.program, ...spec.args], cwd: spec.cwd, env: spec.env },
    settingsJSON: spec.settingsJSON,
    cwd: spec.cwd,
  }
}
