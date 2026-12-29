// Values longer than one `security -i` line are stored as chunks behind a manifest. These tests drive the real runner
// against a fake `security` that cuts a stdin line at 4 KB the way the real one does, so they run on any machine.
// keychain-real.test.ts runs the same runner against a real throwaway keychain on a Mac.
import { describe, expect, it } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { KeychainError, type KeychainSpawn, ServerSecrets, securityRunner } from '../../src/apps/keychain.ts'

const ACCT = `${'c'.repeat(16)}/oauth`
const SECURITY_LINE_LIMIT = 4096
const secretOf = (chars: number) =>
  randomBytes(Math.ceil(chars * 0.75))
    .toString('base64url')
    .slice(0, chars)

class FakeSecurity {
  readonly items = new Map<string, string>()
  readonly calls: Array<{ argv: string[]; stdin: string | undefined }> = []
  readonly lineLengths: number[] = []
  /** Return true to make a write to this account fail with exit 1 (nothing stored). */
  failPut: (account: string) => boolean = () => false
  /** Return true to accept the write with exit 0 but store nothing. */
  dropPut: (account: string) => boolean = () => false
  failDelete: (account: string) => boolean = () => false
  /** Items of other services, listed by `dump-keychain` and never reached by the runner's service-scoped commands. */
  readonly foreign = new Set<string>()
  failDump = false
  /** How many of the next listings print nothing and exit 0, as a real one can while another process writes the keychain. */
  emptyDumps = 0
  /** What a lookup of the service alone answers instead of the truth: a timeout, or another exit. */
  lookupOverride: { code: number; stdout: string; timedOut?: boolean } | undefined
  /** The listing runs past its time limit, as the real spawn reports it. */
  hangDump = false
  /** Finding the default keychain runs past its time limit, as the real spawn reports it. */
  hangDefault = false
  /** What `security default-keychain` prints. */
  defaultKeychainOut = '    "/fake.keychain-db"\n'
  readonly spawn: KeychainSpawn = async (argv, stdin) => {
    this.calls.push({ argv, stdin })
    if (argv[1] === 'default-keychain')
      return this.hangDefault ? { code: -1, stdout: '', timedOut: true } : { code: 0, stdout: this.defaultKeychainOut }
    if (argv[1] === '-i') {
      let code = 0
      for (const line of (stdin ?? '').split('\n')) {
        if (line === '') continue
        this.lineLengths.push(line.length)
        if (line.length >= SECURITY_LINE_LIMIT) return { code: 1, stdout: '' } // cut: the tail is an unknown command
        const m = /^add-generic-password -U -s \S+ -a (\S+) -w (\S+)$/.exec(line)
        if (!m) return { code: 1, stdout: '' }
        const acct = m[1] as string
        if (this.failPut(acct)) code = 1
        else if (!this.dropPut(acct)) this.items.set(acct, m[2] as string)
      }
      return { code, stdout: '' }
    }
    if (argv[1] === 'dump-keychain') {
      if (this.hangDump) return { code: -1, stdout: '', timedOut: true }
      if (this.failDump || argv[2] !== '/fake.keychain-db' || argv.length !== 3) return { code: 1, stdout: '' }
      if (this.emptyDumps > 0) {
        this.emptyDumps--
        return { code: 0, stdout: '' }
      }
      const block = (svc: string, acct: string) =>
        `keychain: "/fake.keychain-db"\nversion: 512\nclass: "genp"\nattributes:\n    "acct"<blob>="${acct}"\n    "svce"<blob>="${svc}"\n`
      const out = [
        ...[...this.items.keys()].map((a) => block('talos-app.direct', a)),
        ...[...this.foreign].map((a) => block('other-service', a)),
      ]
      return { code: 0, stdout: out.join('') }
    }
    // the service alone, no account: is any item of ours there at all (attributes only, never a value)
    if (argv[1] === 'find-generic-password' && !argv.includes('-a')) {
      if (argv.includes('-w') || argv.at(-1) !== '/fake.keychain-db') return { code: 1, stdout: '' }
      if (this.lookupOverride) return this.lookupOverride
      return this.items.size > 0 ? { code: 0, stdout: 'keychain: "/fake.keychain-db"\n' } : { code: 44, stdout: '' }
    }
    const acct = argv[argv.indexOf('-a') + 1] as string
    if (argv[1] === 'find-generic-password') {
      const v = this.items.get(acct)
      return v === undefined ? { code: 44, stdout: '' } : { code: 0, stdout: `${v}\n` }
    }
    if (argv[1] === 'delete-generic-password') {
      if (this.failDelete(acct)) return { code: 1, stdout: '' }
      return { code: this.items.delete(acct) ? 0 : 44, stdout: '' }
    }
    return { code: 1, stdout: '' }
  }
}

function setup() {
  const fake = new FakeSecurity()
  const problems: Array<{ message: string; fields: Record<string, unknown> }> = []
  const readable = { yes: true, asked: [] as string[] }
  const runner = securityRunner(fake.spawn, {
    onProblem: (message, fields) => problems.push({ message, fields }),
    keychainReadable: (path) => {
      readable.asked.push(path)
      return readable.yes
    },
  })
  return { fake, runner, problems, readable }
}

describe('values longer than one security line', () => {
  it('round-trip through chunks, every stdin line stays under 3,100 characters, and no value is in argv', async () => {
    const { fake, runner } = setup()
    for (const chars of [2000, 2247, 2248, 3500, 6000, 10000, 40000]) {
      const secret = secretOf(chars)
      await runner.write(ACCT, secret)
      expect(await runner.read(ACCT)).toBe(secret)
    }
    expect(Math.max(...fake.lineLengths)).toBeLessThan(3100)
    for (const c of fake.calls) expect(c.argv.join(' ').length).toBeLessThan(200)
  })

  it('a delete that leaves a chunk behind fails loudly and is reported', async () => {
    const { fake, runner, problems } = setup()
    await runner.write(ACCT, secretOf(9000))
    fake.failDelete = (a) => a.endsWith('.2')
    await expect(runner.delete(ACCT)).rejects.toBeInstanceOf(KeychainError)
    expect(problems.length).toBe(1)
  })

  it('logout still removes the config when removing the sign-in fails, and then says so', async () => {
    const { fake, runner } = setup()
    const secrets = new ServerSecrets(runner)
    const id = 'd'.repeat(16)
    await secrets.saveOauth(id, { tokens: { access_token: secretOf(9000) } })
    await secrets.saveConfig(id, { type: 'http', url: 'https://x.example.com' })
    fake.failDelete = (a) => a === `${id}/oauth`
    await expect(secrets.logout(id)).rejects.toBeInstanceOf(KeychainError)
    expect(await runner.read(`${id}/config`)).toBeUndefined()
  })
})

describe('a write that does not hold', () => {
  it('a chunk that fails part-way leaves the old value whole and removes the new chunks', async () => {
    const { fake, runner, problems } = setup()
    const old = secretOf(9000)
    await runner.write(ACCT, old)
    const before = new Map(fake.items)
    fake.failPut = (a) => a.endsWith('.2')
    await expect(runner.write(ACCT, secretOf(12000))).rejects.toBeInstanceOf(KeychainError)
    expect(problems.length).toBe(1)
    expect(fake.items).toEqual(before)
    expect(await runner.read(ACCT)).toBe(old)
  })

  it('when the keychain cannot be read after the manifest was written, nothing is deleted and the value survives', async () => {
    const { fake, runner, problems } = setup()
    const next = secretOf(9000)
    let manifestLanded = false
    const spawn = fake.spawn
    const locked: KeychainSpawn = async (argv, stdin) => {
      if (manifestLanded && argv[1] === 'find-generic-password' && argv.includes(ACCT)) return { code: 36, stdout: '' }
      const r = await spawn(argv, stdin)
      if (stdin?.includes(`-a ${ACCT} -w v2.`)) manifestLanded = true
      return r
    }
    await expect(
      securityRunner(locked, { onProblem: (message, fields) => problems.push({ message, fields }) }).write(ACCT, next),
    ).rejects.toBeInstanceOf(KeychainError)
    expect(problems.length).toBeGreaterThan(0)
    expect(fake.items.size).toBe(1 + 5) // the manifest and every new chunk are still there
    expect(await runner.read(ACCT)).toBe(next)
  })

  it('a report never carries the value or the account hash', async () => {
    const { fake, runner, problems } = setup()
    fake.dropPut = () => true
    const secret = secretOf(9000)
    await runner.write(ACCT, secret).catch(() => undefined)
    const text = JSON.stringify(problems)
    expect(text).not.toContain(secret.slice(0, 30))
    expect(text).not.toContain('c'.repeat(16))
    expect(problems[0]?.fields.item).toBe('oauth')
  })

  it('writes that overlap on one account end with one whole value and one chunk set', async () => {
    const { fake, runner } = setup()
    const a = secretOf(8000)
    const b = secretOf(8500)
    await Promise.all([runner.write(ACCT, a), runner.write(ACCT, b)])
    const got = await runner.read(ACCT)
    expect([a, b]).toContain(got as string)
    expect(fake.items.size).toBe(1 + 4)
  })
})

describe('a stored value that is damaged', () => {
  async function stored() {
    const s = setup()
    const secret = secretOf(9000)
    await s.runner.write(ACCT, secret)
    return { ...s, secret }
  }

  it('a changed chunk fails the hash', async () => {
    const { fake, runner } = await stored()
    const chunk = [...fake.items.keys()].find((k) => k !== ACCT) as string
    const v = fake.items.get(chunk) as string
    fake.items.set(chunk, `${v.slice(0, 10)}${v[10] === 'A' ? 'B' : 'A'}${v.slice(11)}`)
    await expect(runner.read(ACCT)).rejects.toBeInstanceOf(KeychainError)
  })

  it('a manifest that is not ours or names too many chunks is refused', async () => {
    const { fake, runner } = await stored()
    fake.items.set(ACCT, `v2.${'0'.repeat(8)}.99999.${'0'.repeat(64)}`)
    await expect(runner.read(ACCT)).rejects.toBeInstanceOf(KeychainError)
    expect(fake.calls.filter((c) => c.argv[1] === 'find-generic-password').length).toBeLessThan(40)
  })
})

describe('the item with the refreshed tokens is damaged', () => {
  const id = 'e'.repeat(16)
  const REFRESH = `${id}/refresh`
  const damage: Record<string, (fake: FakeSecurity) => void> = {
    'a piece is missing': (f) =>
      void f.items.delete([...f.items.keys()].find((k) => k.startsWith(`${REFRESH}.`)) ?? ''),
    'not ours': (f) => void f.items.set(REFRESH, 'something else'),
    'not UTF-8': (f) => void f.items.set(REFRESH, 'v1._w'),
    'not JSON': (f) => void f.items.set(REFRESH, `v1.${Buffer.from('nope').toString('base64url')}`),
  }
  const stored = async () => {
    const s = setup()
    const secrets = new ServerSecrets(s.runner)
    const own = { tokens: { access_token: 'fake-own' } }
    const base = await secrets.saveOauth(id, own)
    await secrets.saveRefreshed(id, base, { tokens: { access_token: secretOf(9000) } })
    return { ...s, secrets, own, base }
  }
  for (const [name, spoil] of Object.entries(damage)) {
    it(`${name}: the sign-in itself still loads, and the next refresh is stored over it`, async () => {
      const { fake, secrets, own, base } = await stored()
      spoil(fake)
      expect(await secrets.loadOauth(id)).toEqual(own)
      const next = { tokens: { access_token: 'fake-next' } }
      expect(await secrets.saveRefreshed(id, base, next)).toBe(true)
      expect(await secrets.loadOauth(id)).toEqual(next)
    })
    it(`${name}: a new sign-in removes it`, async () => {
      const { fake, secrets } = await stored()
      spoil(fake)
      const fresh = { tokens: { access_token: 'fake-new' } }
      await secrets.saveOauth(id, fresh)
      expect(await secrets.loadOauth(id)).toEqual(fresh)
      expect([...fake.items.keys()]).toEqual([`${id}/oauth`])
    })
  }
  it('one that only cannot be read right now is not taken for damaged: loading fails, and nothing is deleted', async () => {
    const { fake, secrets, own } = await stored()
    const locked = securityRunner((argv, stdin) =>
      argv.includes(REFRESH) && argv[1] === 'find-generic-password'
        ? Promise.resolve({ code: 36, stdout: '' })
        : fake.spawn(argv, stdin),
    )
    await expect(new ServerSecrets(locked).loadOauth(id)).rejects.toBeInstanceOf(KeychainError)
    await new ServerSecrets(locked).saveOauth(id, own) // the same sign-in: its refresh still counts
    expect(await secrets.loadOauth(id)).not.toEqual(own)
  })
})

describe('delete and logout sweep every piece of the account', () => {
  const OTHER = `${'d'.repeat(16)}/oauth`
  const orphans = [`${ACCT}.aaaaaaaa.0`, `${ACCT}.aaaaaaaa.1`, `${ACCT}.bbbbbbbb.0`, `${ACCT}.bbbbbbbb.7`]
  // names that start like a piece of ACCT but are not one, plus another account's pieces and another service's item
  const survivors = [
    `${ACCT}.1.0`,
    `${ACCT}.aaaaaaaa`,
    `${ACCT}.aaaaaaaa.0.0`,
    `${ACCT}x.aaaaaaaa.0`,
    `${OTHER}.aaaaaaaa.0`,
  ]

  function plant(fake: FakeSecurity) {
    for (const a of orphans) fake.items.set(a, 'v1.AAAA')
    for (const a of survivors) fake.items.set(a, 'v1.BBBB')
    fake.foreign.add(`${ACCT}.aaaaaaaa.9`)
  }

  it('removes pieces left by earlier failed writes, and only the pieces of this account', async () => {
    const { fake, runner } = setup()
    await runner.write(ACCT, secretOf(9000))
    plant(fake)
    await runner.delete(ACCT)
    expect([...fake.items.keys()].sort()).toEqual([...survivors].sort())
    expect(fake.foreign.has(`${ACCT}.aaaaaaaa.9`)).toBe(true)
    // nothing outside this account's own pieces was even asked to be deleted
    const asked = fake.calls
      .filter((c) => c.argv[1] === 'delete-generic-password')
      .map((c) => c.argv[c.argv.indexOf('-a') + 1])
    expect(asked).not.toContain(`${ACCT}.aaaaaaaa.9`)
  })

  it('an empty listing of a keychain file that is missing or unreadable is not "nothing of ours": the sweep fails', async () => {
    const { fake, runner, problems, readable } = setup()
    await runner.write(ACCT, secretOf(9000))
    fake.items.clear() // the lookup would say 44, as security does for a file it cannot open
    readable.yes = false
    fake.emptyDumps = 99
    await expect(runner.delete(ACCT)).rejects.toThrow('leftover pieces could not be checked')
    expect(problems.length).toBe(1)
  })
})
