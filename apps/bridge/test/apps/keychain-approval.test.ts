import { describe, expect, it } from 'bun:test'
import { KeychainError, type KeychainSpawn, securityRunner, serverIdOf } from '../../src/apps/keychain.ts'
import { memSecrets } from './helpers.ts'

type Call = { argv: string[]; stdin: string | undefined }

function spy(handler: (c: Call) => { code: number; stdout: string } = () => ({ code: 0, stdout: '' })) {
  const calls: Call[] = []
  const spawn: KeychainSpawn = async (argv, stdin) => {
    const c = { argv, stdin }
    calls.push(c)
    return handler(c)
  }
  return { calls, spawn }
}
const ACCT = `${'a'.repeat(16)}/config`

describe('the real Keychain runner (against a spawn spy; the real Keychain is never touched)', () => {
  it('writes through `security -i` with the value on STDIN, never in argv', async () => {
    const store = new Map<string, string>()
    const s = spy((c) => {
      const m = c.stdin ? /-a (\S+) -w (\S+)\n/.exec(c.stdin) : null
      if (m) {
        store.set(m[1] as string, m[2] as string)
        return { code: 0, stdout: '' }
      }
      const v = store.get(c.argv[c.argv.indexOf('-a') + 1] as string)
      return v ? { code: 0, stdout: `${v}\n` } : { code: 44, stdout: '' }
    })
    const secret = 'Bearer s3cr3t-value-123'
    await securityRunner(s.spawn).write(ACCT, secret)
    const writes = s.calls.filter((c) => c.stdin !== undefined)
    expect(writes.length).toBe(1)
    expect(writes[0]?.argv).toEqual(['/usr/bin/security', '-i'])
    const line = writes[0]?.stdin ?? ''
    expect(line).toStartWith(`add-generic-password -U -s talos-app.direct -a ${ACCT} -w v1.`)
    expect(line.endsWith('\n')).toBe(true)
    expect(JSON.stringify(s.calls.map((c) => c.argv))).not.toContain('s3cr3t')
    // not even encoded in a way that survives a plain grep of the stdin
    expect(line).not.toContain('s3cr3t')
  })
  it('a locked or unreadable Keychain is an error, not "missing"', async () => {
    const r = securityRunner(spy(() => ({ code: 36, stdout: '' })).spawn)
    await expect(r.read(ACCT)).rejects.toBeInstanceOf(KeychainError)
    await expect(r.write(ACCT, 'x')).rejects.toBeInstanceOf(KeychainError)
  })
  it('an account that could carry a command is refused before anything is spawned', async () => {
    const s = spy()
    const r = securityRunner(s.spawn)
    for (const bad of [
      'x',
      `${'a'.repeat(16)}/config\nadd-generic-password -s evil`,
      `${'a'.repeat(16)}/other`,
      `${'A'.repeat(16)}/config`,
      '../../x',
    ]) {
      await expect(r.write(bad, 'v')).rejects.toBeInstanceOf(KeychainError)
      await expect(r.read(bad)).rejects.toBeInstanceOf(KeychainError)
    }
    expect(s.calls.length).toBe(0)
  })
})

describe('server secrets', () => {
  it('approval binds server, URL, headers and command', async () => {
    const { secrets } = memSecrets()
    const id = serverIdOf('s', 'local')
    const cfg = { type: 'http' as const, url: 'https://x.example.com/mcp', headers: { A: '1' } }
    const a = await secrets.fingerprint(id, cfg)
    expect(await secrets.fingerprint(id, { ...cfg, headers: { A: '2' } })).not.toBe(a)
    expect(await secrets.fingerprint(id, { ...cfg, url: 'https://y.example.com/mcp' })).not.toBe(a)
    expect(await secrets.fingerprint(id, { type: 'stdio', command: 'node', args: ['a'] })).not.toBe(
      await secrets.fingerprint(id, { type: 'stdio', command: 'node', args: ['b'] }),
    )
    expect(await secrets.fingerprint(serverIdOf('s2', 'local'), cfg)).not.toBe(a)
  })
})
