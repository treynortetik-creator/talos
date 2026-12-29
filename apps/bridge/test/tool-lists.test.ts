import { describe, expect, test } from 'bun:test'
import type { BridgeContext } from '../src/context.ts'
import { callTool, toolsFor } from '../src/tools/index.ts'

const names = (l: Array<{ name: string }>) => l.map((t) => t.name)

// A context that cannot do anything: a tool that gets past the checks in callTool fails inside its handler, which is
// a different message from the ones asserted on.
const bare = (extra: Record<string, unknown>) => extra as unknown as BridgeContext
describe('which tools a headless process may run', () => {
  test('only these are not refused as needing a live session', async () => {
    const allowed: string[] = []
    for (const name of names(toolsFor({ scheduler: 'auto', apps: true }))) {
      const r = await callTool(bare({ mode: 'headless', env: { scheduler: 'auto', apps: true } }), name, {})
      if (!/needs a live session/.test(r.content[0]?.text ?? '')) allowed.push(name)
    }
    expect(new Set(allowed)).toEqual(
      new Set([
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
        'widget_save',
        'widget_list',
        'library_pinned',
        'talos_help',
      ]),
    )
  })
})
