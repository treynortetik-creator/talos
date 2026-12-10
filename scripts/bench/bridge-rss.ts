// Run from the checkout with bun scripts/bench/bridge-rss.ts. Each sample is a new live bridge.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { FakeClaude, FakeRelay, loadExampleConfig } from '../../packages/testkit/src/index.ts'

// FakeClaude supplies the child with an isolated HOME. Keep session and service overrides out of each run.
for (const key of Object.keys(process.env)) {
  if (key !== 'PATH' && key !== 'TMPDIR') delete process.env[key]
}

async function sample() {
  const relay = await new FakeRelay().start()
  const home = mkdtempSync(join(tmpdir(), 'bridge-rss-'))
  const bridge = new FakeClaude({
    command: process.execPath,
    args: ['run', resolve(import.meta.dir, '../../apps/bridge/src/server.ts')],
    cwd: home,
    env: { TALOS_APP_BRIDGE: '1', TALOS_APP_HOME: home, TALOS_APP_RELAY_URL: relay.httpUrl, TALOS_TEST_ROOT: home },
  })
  try {
    const key = relay.bridgeKey
    writeFileSync(
      join(home, 'bridge.key'),
      JSON.stringify({
        v: 1,
        pkcs8: key.privateKeyPkcs8B64,
        public: key.publicKeyB64,
        key_id: key.keyId,
      }),
      { mode: 0o600 },
    )
    writeFileSync(join(home, 'config.json'), JSON.stringify(loadExampleConfig('default')))
    await bridge.start()
    await relay.expectFrame('ready', () => true, { direction: 'to_bridge', timeoutMs: 15000 })
    await Bun.sleep(60_000)
    const { pid } = JSON.parse(readFileSync(join(home, 'bridge.pid'), 'utf8'))
    const rss = Number(
      execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], {
        encoding: 'utf8',
        env: { HOME: home, PATH: process.env.PATH },
      }).trim(),
    )
    if (!(rss > 0 && relay.bridgeConnected)) throw new Error('No RSS sample for a connected bridge')
    return rss
  } finally {
    await bridge.stop()
    await relay.stop()
    rmSync(home, { recursive: true, force: true })
  }
}

const samples: number[] = []
while (samples.length < 5) {
  samples.push(await sample())
  console.log(`run ${samples.length}: ${samples.at(-1)} KiB`)
}
console.log(`median: ${samples.sort((a, b) => a - b)[2]} KiB`)
