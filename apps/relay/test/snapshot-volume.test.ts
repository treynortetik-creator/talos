// R1-6: the snapshots directory counts toward the volume's soft cap (the sweep warns when the volume is over it).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createLogger } from '../src/core/log.ts'
import { startRelay } from '../src/index.ts'
import { testEnv } from './helpers/fake-services.ts'

let dir = ''
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('volume soft cap', () => {
  it('counts the snapshots directory', async () => {
    dir = mkdtempSync(join(tmpdir(), 'snap-vol-'))
    mkdirSync(join(dir, 'snapshots'))
    writeFileSync(
      join(dir, 'snapshots', 'relay-20261201T000000000Z-before-v1.0.0.sqlite'),
      Buffer.alloc(2 * 1024 * 1024),
    )
    const written: string[] = []
    const log = createLogger('info', { destination: { write: (line: string) => void written.push(line) } })
    const relay = await startRelay({
      env: testEnv({ DATA_DIR: dir, VOLUME_SOFT_CAP_MB: '1' }),
      log,
      host: '127.0.0.1',
      port: 0,
    })
    await relay.stop()
    expect(written.join('')).toContain('volume soft cap exceeded')
  })
})
