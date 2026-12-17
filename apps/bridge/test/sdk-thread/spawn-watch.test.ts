import { expect, it } from 'bun:test'
import { EventEmitter } from 'node:events'
import { spawnDetached } from '../../src/sdk-thread/spawn.ts'

// The watcher in the child's group ends it with TERM, then KILL after 5 s. It runs with the CLI's inherited PATH, so an earlier PATH
// entry on a hung mount (NFS, SMB) would block the lookup of `sleep` and `kill -KILL 0` would never run: the watcher fixes its own PATH.
it('the group watcher looks up sleep on a fixed PATH, ahead of the inherited one, so a hung mount cannot stop the KILL', () => {
  let script = ''
  const fake = ((_cmd: string, args: string[]) => {
    script = args[1] ?? ''
    return new EventEmitter() // no pid: the spawn is treated as failed, which is all this needs
  }) as never
  spawnDetached({ command: 'claude', args: [], env: { PATH: '/hung/mount:/usr/bin' } } as never, { spawn: fake })
  const watcher = script.split('\n').find((l) => l.includes('kill -TERM 0')) ?? ''
  expect(watcher).toContain(
    "trap '' TERM; PATH=/usr/bin:/bin${PATH:+:$PATH}; read -r _ <&3; kill -TERM 0; sleep 5; kill -KILL 0;",
  )
})
