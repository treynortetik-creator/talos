// FakeClaude.start() when the child is gone before the MCP handshake and nobody is told. The SDK learns of a dead child only
// from the process object's `close` event, which it listens for after spawn() returns. Under load, Bun can see a fast child's
// exit inside spawn() itself: exitCode is set, and `close` never reaches that listener. The initialize request then sat until
// the SDK's 60 s request timeout. Here the listener is taken off, which is the same silence, every time.
import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { FakeClaude } from '../src/fake-claude.ts'
import { t } from '../src/time-factor.ts'

type Spawned = {
  _process?: { removeAllListeners(event: string): void }
  _serverParams: { env: Record<string, string> }
  start(): Promise<void>
}

describe('FakeClaude.start() with a child that exits before the handshake', () => {
  it(
    'rejects within seconds when the transport never reports the exit, and removes the bridge folder',
    async () => {
      // the last argument makes this a "bridge spawn", so FakeClaude makes it a throw-away folder that must go
      const claude = new FakeClaude({
        command: process.execPath,
        args: ['-e', 'process.exit(3)', '/nonexistent/apps/bridge/src/server.ts'],
      })
      const transport = (claude as unknown as { transport: Spawned }).transport
      const spawnChild = transport.start.bind(transport)
      transport.start = () => {
        const started = spawnChild()
        transport._process?.removeAllListeners('close')
        return started
      }
      const root = transport._serverParams.env.TALOS_TEST_ROOT as string
      expect(existsSync(root)).toBe(true)

      let timer: ReturnType<typeof setTimeout> | undefined
      const outcome = await Promise.race([
        claude.start().then(
          () => 'resolved',
          (e: Error) => e.message,
        ),
        new Promise<string>((r) => {
          timer = setTimeout(() => r('still pending after 5 s'), 5000)
        }),
      ])
      clearTimeout(timer)

      expect(outcome).toMatch(/exited \(code 3, signal null\) before the MCP handshake/)
      expect(existsSync(root)).toBe(false)
    },
    t(20_000),
  )
})
