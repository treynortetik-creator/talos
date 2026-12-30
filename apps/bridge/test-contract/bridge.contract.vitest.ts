import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type BridgeHandle, type BridgeHarness, defineBridgeContract, FakeClaude } from '@talos-app/testkit'
import { bridgeEnv, makeRoot, removeRoot, writeBridgeHome } from './bridge-env.ts'

const BRIDGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')

async function spawn(root: string, home: string, relayHttp: string): Promise<BridgeHandle> {
  const claude = await new FakeClaude({
    command: 'bun',
    args: ['run', join(BRIDGE_DIR, 'src', 'server.ts')],
    cwd: BRIDGE_DIR,
    // the child's HOME, inbox, Claude folder and Chronos are all under `root`: nothing of the owner's real home is read
    env: bridgeEnv(home, relayHttp, root),
  }).start()
  const handle: BridgeHandle = {
    claude,
    stop: async () => {
      await claude.stop()
      removeRoot(root)
    },
  }
  return handle
}

const harness: BridgeHarness = {
  async launch(relay, pinned) {
    const root = makeRoot()
    const home = join(root, 'home')
    writeBridgeHome(
      home,
      relay.bridgeKey,
      Object.entries(pinned).map(([id, jwk]) => ({ id, pubkey_jwk: jwk })),
    )
    return spawn(root, home, relay.httpUrl)
  },
}

defineBridgeContract('real bridge (bun, stdio)', harness)
