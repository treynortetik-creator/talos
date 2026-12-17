// Main's Tools-tab list (supervisor/main-sdk-mcp-list.ts): a server enabled after launch is kept as Starting, and does not make
// the list poll every 3 s until the restart (#1585).
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setMcpOff } from '../../src/mcp-off.ts'
import { startingOf } from '../../src/mcp-off-list.ts'
import type { SdkQuery } from '../../src/sdk-thread/port.ts'
import { MainMcpList } from '../../src/supervisor/main-sdk-mcp-list.ts'

describe('MainMcpList', () => {
  test('a server enabled by another session after launch is not counted as pending for the poll rate', async () => {
    const home = mkdtempSync(join(tmpdir(), 'talos-mcplist-'))
    try {
      let calls = 0
      const active = {
        mcpServerStatus: async () => {
          calls++
          return [{ name: 'echo', status: 'connected' }]
        },
      } as unknown as SdkQuery
      let now = 1_000_000
      const list = new MainMcpList({ home: () => home, session: () => 's1', wallMs: () => now, current: () => active })
      setMcpOff(home, 'files', true)
      await list.publish(active) // launch: `files` is denied
      setMcpOff(home, 'files', false) // enabled from a thread
      startingOf(active).add('files') // or typed in Main itself: kept as Starting until the restart
      await list.publish(active)
      expect(calls).toBe(2)
      now += 10_000 // ten seconds later: a settled list waits for 60 s
      list.tick(active)
      await Bun.sleep(20)
      expect(calls).toBe(2)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
