import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { newUlid } from '@talos-app/protocol'
import { mkFrame, t } from '@talos-app/testkit'
import { expectAnswer, type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000))

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

// /tmp, not TMPDIR: a CI run's TMPDIR is under ~/.cache, and a folder inside a hidden folder is refused by design
const fresh = () => {
  const top = realpathSync(mkdtempSync(join(realpathSync('/tmp'), 'talos-agentsmd-bridge-')))
  const folder = join(top, 'trip')
  mkdirSync(folder)
  return folder
}
const trip = {
  id: 'trip',
  name: 'Trip',
  kind: 'fixed',
  order: 5,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  session: 'dedicated',
}

async function start(folder: string) {
  h = await startHarness({
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [...c.threads, { ...trip, session_opts: { cwd: folder } }],
      dedicated: { enabled: true },
    })) as never,
    bridge: {
      files: { rootFor: (id) => (id === 'trip' ? folder : null) },
      agentsMd: { ownFolder: (id) => (id === 'trip' ? folder : null) },
    },
  })
  return h
}
const ask = async (x: Harness, type: 'agents_md.read' | 'agents_md.write', body: Record<string, unknown> = {}) => {
  const f = await x.app.sign({ ...mkFrame(type), request_id: newUlid(), thread_id: 'trip', ...body })
  x.app.send(f)
  return f
}
const answer = (x: Harness, f: Record<string, unknown>) => expectAnswer(x.app, 'agents_md.file', f)
describe('agents_md.* through the real Bridge', () => {
  test('the same signed save sent twice is refused the second time, and saves nothing more', async () => {
    const folder = fresh()
    const x = await start(folder)
    const f = await ask(x, 'agents_md.write', { text: 'one\n', base_sha: null })
    await answer(x, f)
    writeFileSync(join(folder, 'AGENTS.md'), 'changed at the Mac\n')
    x.app.send(f)
    await waitFor(
      () => x.app.rec.frames.some((r) => r.raw.type === 'error' && r.raw.ref === f.id),
      5000,
      'replay refused',
    )
    expect(readFileSync(join(folder, 'AGENTS.md'), 'utf8')).toBe('changed at the Mac\n')
  })
})
