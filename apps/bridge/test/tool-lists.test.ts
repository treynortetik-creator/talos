// Pins what each agent tool list holds, in what order, and the exact words agents are told. Written before the tools
// moved into one table, and left alone since: a tool that changes group, or a changed word, fails here.
import { describe, expect, test } from 'bun:test'
import type { BridgeContext } from '../src/context.ts'
import { ALL_TOOLS, callTool, toolsFor, WORKER_TOOLS } from '../src/tools/index.ts'

const names = (l: Array<{ name: string }>) => l.map((t) => t.name)

const APPS = ['app_show', 'app_result', 'list_apps']

// A context that cannot do anything: a tool that gets past the checks in callTool fails inside its handler, which is
// a different message from the ones asserted on.
const bare = (extra: Record<string, unknown>) => extra as unknown as BridgeContext
const everyTool = [...names(ALL_TOOLS), ...APPS, 'read_inbound']

describe('which tools a headless process may run', () => {
  test('only these are not refused as needing a live session', async () => {
    const allowed: string[] = []
    for (const name of names(toolsFor({ scheduler: 'auto', apps: true }))) {
      const r = await callTool(bare({ mode: 'headless', env: { scheduler: 'auto', apps: true } }), name, {})
      if (!/needs a live session/.test(r.content[0]?.text ?? '')) allowed.push(name)
    }
    expect(allowed).toEqual([
      'reply',
      'attach',
      'card',
      'set_status',
      'list_threads',
      'read_thread',
      'search_messages',
      'inbox_raw',
      'schedules_list',
      'settings_read',
      'publish_page',
      'library_pinned',
      'talos_help',
    ])
  })
})

describe('which tools are locked to a worker thread', () => {
  const worker = () =>
    bare({
      mode: 'live',
      env: { scheduler: 'auto', workerThread: 'trip' },
      worker: { thread: 'trip' },
      config: {
        refresh() {},
        config: {
          dedicated: { enabled: true },
          threads: [{ id: 'trip', session: 'dedicated' }],
        },
      },
      ledger: { get: () => undefined },
    })

  test('a worker that names another thread is refused only on these', async () => {
    const locked: string[] = []
    for (const name of names(WORKER_TOOLS)) {
      const r = await callTool(worker(), name, { thread_id: 'garden', chat_id: 'garden' })
      if (/can only post there/.test(r.content[0]?.text ?? '')) locked.push(name)
    }
    expect(locked).toEqual([
      'reply',
      'attach',
      'card',
      'no_answer',
      'set_status',
      'create_thread',
      'read_thread',
      'search_messages',
      'schedule_propose',
      'job_steps',
      'config_propose',
      'publish_page',
      'handoff',
      'slack_reply',
      'request_secret',
    ])
  })

  test('a tool a worker does not have is unknown to it', async () => {
    for (const name of everyTool.filter((n) => !names(WORKER_TOOLS).includes(n))) {
      const r = await callTool(worker(), name, {})
      expect(r.content[0]?.text, name).toBe(`unknown tool ${name}`)
    }
  })
})
