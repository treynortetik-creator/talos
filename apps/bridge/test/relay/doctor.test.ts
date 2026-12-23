// doctor: the `relay release` row points at `relay connect` or `relay update`; a `relay connect` row only when connected.
import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { cli, connectProject, useWorldCleanup, type World, world } from './helpers.ts'

useWorldCleanup()

type Row = { name: string; level: string; detail: string }
const rows = async (w: World): Promise<Row[]> => {
  const r = await cli(w, ['doctor', '--json', '--agent-dir', join(w.home, 'none')])
  return (JSON.parse(r.out) as { checks: Row[] }).checks
}

describe('doctor: relay release and relay connect', () => {
  test('connected but the token is gone from the key store: a warning that says what to do', async () => {
    const w = world({ relayRelease: '0.1.6' })
    await connectProject(w)
    w.secrets.data.clear()
    const row = (await rows(w)).find((x) => x.name === 'relay connect')
    expect(row?.level).toBe('warn')
    expect(row?.detail).toContain('talos-app relay connect')
  })
})

describe('doctor: a damaged connection file', () => {
  test('doctor identifies the unreadable connection that blocks its proposed fix', async () => {
    const { writeFileSync } = await import('node:fs')
    const w = world()
    writeFileSync(join(w.home, 'relay-connect.json'), '{')
    const checks = await rows(w)
    const connect = await cli(w, ['relay', 'connect'])
    expect(connect.code).toBe(1)
    expect(connect.err).toContain('not readable')
    expect(checks.find((r) => r.name === 'relay release')?.detail).toContain('talos-app relay connect')
    const row = checks.find((r) => r.name === 'relay connect')
    expect(row?.level).toBe('warn')
    // the row names the file and says to remove it
    expect(row?.detail).toContain('relay-connect.json')
    expect(row?.detail).toContain('remove the file')
  })
})
