// startRelay with the real registerModules: when a registration that runs after core's throws, the database goes back to its
// pre-migration snapshot and nothing else has been touched (core's sweeps have not run yet).
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCryptoService } from '../src/core/crypto.ts'
import { createLogger } from '../src/core/log.ts'
import { startRelay } from '../src/index.ts'
import { migrate } from '../src/migrate.ts'
import { listSnapshots } from '../src/snapshot.ts'
import { TEST_DATA_KEY, testEnv } from './helpers/fake-services.ts'

vi.mock('../src/hooks/index.ts', async (orig) => ({
  ...(await orig<typeof import('../src/hooks/index.ts')>()),
  register: () => {
    throw new Error('hooks register failed')
  },
}))

let dir = ''
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** An older relay's volume: only core's migrations are applied, so auth's and hooks' are pending. */
function olderVolume(): void {
  dir = mkdtempSync(join(tmpdir(), 'snap-start-'))
  const old = new Database(join(dir, 'relay.sqlite'))
  migrate(old, { modules: ['core'] })
  old.close()
}
const modulesApplied = (): string[] => {
  const d = new Database(join(dir, 'relay.sqlite'), { readonly: true })
  const rows = d.prepare('select distinct module from _migrations').all() as Array<{ module: string }>
  d.close()
  return rows.map((r) => r.module)
}
function recorder() {
  const written: string[] = []
  const log = createLogger('info', { destination: { write: (line: string) => void written.push(line) } })
  return { written, log }
}

describe('startRelay start-up failure', () => {
  it('R1-1: a registration that throws after core leaves the pre-migration database and the files core would sweep', async () => {
    olderVolume()
    mkdirSync(join(dir, 'pages'), { recursive: true })
    const stray = join(dir, 'pages', 'orphan.tmp') // sweepPages removes a stray file like this one as soon as the runtime starts
    writeFileSync(stray, 'a page file')
    const { written, log } = recorder()
    await expect(startRelay({ env: testEnv({ DATA_DIR: dir }), log, host: '127.0.0.1', port: 0 })).rejects.toThrow(
      'hooks register failed',
    )
    expect(written.join('')).toContain('start-up check failed; database restored from its snapshot, exiting')
    expect(existsSync(stray)).toBe(true) // the sweep never ran
    expect(modulesApplied()).toEqual(['core']) // auth and hooks migrations undone
    expect(listSnapshots(dir)).toEqual([])
  })

  it('R1-7: a DATA_KEY that does not match the volume rolls the migration back too', async () => {
    olderVolume()
    const old = new Database(join(dir, 'relay.sqlite'))
    const stored = Buffer.from(
      createCryptoService(TEST_DATA_KEY).encrypt(
        new TextEncoder().encode('talos-data-key-check'),
        'core_state:data_key_check',
      ),
    ).toString('base64')
    old.prepare("insert into core_state (key, value) values ('data_key_check', ?)").run(stored)
    old.close()
    const otherKey = Buffer.alloc(32, 5).toString('base64')
    const { written, log } = recorder()
    await expect(
      startRelay({ env: testEnv({ DATA_DIR: dir, DATA_KEY: otherKey }), log, host: '127.0.0.1', port: 0 }),
    ).rejects.toThrow(/DATA_KEY/)
    expect(written.join('')).toContain('data key check failed; database restored from its snapshot, exiting')
    expect(modulesApplied()).toEqual(['core'])
  })
})
