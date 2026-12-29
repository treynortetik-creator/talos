// The SecretStore backends (supervisor contract, section 5) against spawn spies and a temp folder: no real Keychain or keyring
// is touched. The Secret Service exit codes mirror what secret-tool 0.21 really does (checked on Arch).
import { describe, expect, it } from 'bun:test'
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { parseMountinfo, pathIssue } from '../src/secrets/platform.ts'
import {
  encodeValue,
  fileSecretStore,
  isUnavailableStore,
  macosKeychainStore,
  openSecretStore,
  type SecretSpawn,
  type SecretSpawnResult,
  secretServiceStore,
} from '../src/secrets/store.ts'
import { testTempDir } from './temp-dirs.ts'

type Call = { argv: string[]; stdin: string | undefined; env: Record<string, string> | undefined }

function spy(handler: (c: Call) => Partial<SecretSpawnResult> = () => ({})) {
  const calls: Call[] = []
  const spawn: SecretSpawn = async (argv, stdin, env) => {
    const c = { argv, stdin, env }
    calls.push(c)
    return { code: 0, stdout: '', stderr: '', ...handler(c) }
  }
  return { calls, spawn }
}

/**
 * A fake secret-tool with a real item table, behaving as secret-tool 0.21 with gnome-keyring 51 does:
 * - down: no bus, every call exits 1 with a message
 * - locked: lookup and clear exit 1 SAY NOTHING (like a missing item) and clear removes nothing; search still lists the item;
 *   store fails with a message
 * - cannotStore: answers lookups (quiet misses) but every store fails (headless WSL: no collection, no prompter)
 */
function fakeSecretTool(opts: { down?: boolean; locked?: boolean; cannotStore?: boolean; onStore?: () => void } = {}) {
  const items = new Map<string, string>()
  const key = (a: string[]) => `${a[a.indexOf('service') + 1]}|${a[a.indexOf('account') + 1]}`
  return {
    items,
    ...spy(({ argv, stdin }) => {
      if (opts.down) return { code: 1, stderr: 'secret-tool: Could not connect: No such file or directory\n' }
      const k = key(argv)
      if (argv[1] === 'lookup') return items.has(k) && !opts.locked ? { stdout: items.get(k) } : { code: 1 }
      if (argv[1] === 'search')
        return items.has(k)
          ? {
              stdout: `[/org/freedesktop/secrets/collection/login/1]\nlabel = x\n`,
              ...(opts.locked ? { stderr: 'secret-tool: Cannot get secret of a locked object\n' } : {}),
            }
          : {}
      if (argv[1] === 'store') {
        opts.onStore?.()
        if (opts.locked) return { code: 1, stderr: 'secret-tool: Cannot create an item in a locked collection\n' }
        if (opts.cannotStore)
          return {
            code: 1,
            stderr: 'secret-tool: Object does not exist at path “/org/freedesktop/secrets/collection/login”\n',
          }
        items.set(k, stdin ?? '')
        return {}
      }
      if (argv[1] === 'clear') return !opts.locked && items.delete(k) ? {} : { code: 1 }
      return { code: 2, stderr: 'usage' }
    }),
  }
}

const SECRET = 'Bearer s3cr3t-value-123'
function tmp(): string {
  return testTempDir('talos-secrets-')
}

const noIssue = () => null

describe('macos_keychain (against a spawn spy)', () => {
  it('writes through `security -i` with the value on stdin, never argv, after reading that the slot is free', async () => {
    const s = spy(({ argv }) => (argv[1] === 'find-generic-password' ? { code: 44 } : {}))
    await macosKeychainStore(s.spawn).set('com.talos.app.launch-seal', 'confirmed-launch-v1', SECRET)
    expect(s.calls.map((c) => c.argv[1])).toEqual(['find-generic-password', '-i'])
    expect(s.calls[1]?.stdin).toStartWith(
      'add-generic-password -U -s com.talos.app.launch-seal -a confirmed-launch-v1 -w v1.',
    )
    expect(JSON.stringify(s.calls)).not.toContain('s3cr3t')
  })
  it('never replaces an item that is not ours, or one it cannot read', async () => {
    const theirs = spy(({ argv }) => (argv[1] === 'find-generic-password' ? { stdout: 'someone-else\n' } : {}))
    await expect(macosKeychainStore(theirs.spawn).set('svc', 'acct', 'x')).rejects.toMatchObject({ code: 'not_ours' })
    expect(theirs.calls.length).toBe(1)
    const locked = spy(() => ({ code: 36 }))
    await expect(macosKeychainStore(locked.spawn).set('svc', 'acct', 'x')).rejects.toMatchObject({ code: 'locked' })
    expect(locked.calls.length).toBe(1)
  })
  it('never sends a line `security -i` would cut (about 4 KB): a large value is refused, nothing written', async () => {
    const s = spy(({ argv }) => (argv[1] === 'find-generic-password' ? { code: 44 } : {}))
    await expect(macosKeychainStore(s.spawn).set('svc', 'acct', 'x'.repeat(4000))).rejects.toMatchObject({
      code: 'unavailable',
    })
    expect(s.calls.map((c) => c.argv[1])).toEqual(['find-generic-password'])
    await macosKeychainStore(s.spawn).set('svc', 'acct', 'x'.repeat(2500))
    expect(s.calls.at(-1)?.argv[1]).toBe('-i')
  })
  it('refuses a name that could break the `security -i` line', async () => {
    const s = spy()
    const k = macosKeychainStore(s.spawn)
    for (const bad of ['a b', 'a\nadd-generic-password', 'a"b', '', 'x'.repeat(201)])
      await expect(k.set('svc', bad, 'v')).rejects.toMatchObject({ code: 'bad_account' })
    expect(s.calls.length).toBe(0)
  })
})

describe('secret_service (against a fake secret-tool)', () => {
  it('stores with the value on stdin, no newline, and reads it back', async () => {
    const t = fakeSecretTool()
    const st = secretServiceStore(t.spawn)
    await st.set('talos-app.direct', 'abc/oauth', SECRET)
    const store = t.calls.find((c) => c.argv[1] === 'store')
    expect(store?.argv).toEqual([
      'secret-tool',
      'store',
      '--label=Talos: talos-app.direct abc/oauth',
      'service',
      'talos-app.direct',
      'account',
      'abc/oauth',
    ])
    expect(store?.stdin?.endsWith('\n')).toBe(false)
    expect(JSON.stringify(t.calls)).not.toContain('s3cr3t')
    expect(await st.get('talos-app.direct', 'abc/oauth')).toBe(SECRET)
    await st.delete('talos-app.direct', 'abc/oauth')
    expect(await st.get('talos-app.direct', 'abc/oauth')).toBeUndefined()
    await st.delete('talos-app.direct', 'abc/oauth') // missing: exit 1, nothing on stderr
  })
  it('never replaces an item another program keeps under the same attributes', async () => {
    const t = fakeSecretTool()
    t.items.set('svc|acct', 'their-password')
    await expect(secretServiceStore(t.spawn).set('svc', 'acct', 'mine')).rejects.toMatchObject({ code: 'not_ours' })
    expect(t.items.get('svc|acct')).toBe('their-password')
  })
  it('a LOCKED keyring is not "missing": get and set say locked, and delete never reports a kept token gone', async () => {
    const t = fakeSecretTool({ locked: true })
    t.items.set('talos-app.direct|abc/oauth', encodeValue(SECRET))
    const st = secretServiceStore(t.spawn)
    await expect(st.get('talos-app.direct', 'abc/oauth')).rejects.toMatchObject({ code: 'locked' })
    await expect(st.set('talos-app.direct', 'abc/oauth', 'x')).rejects.toMatchObject({ code: 'locked' })
    await expect(st.delete('talos-app.direct', 'abc/oauth')).rejects.toMatchObject({ code: 'locked' })
    expect(t.items.has('talos-app.direct|abc/oauth')).toBe(true)
    // a truly missing item in a locked keyring is still just missing
    expect(await st.get('talos-app.direct', 'other/oauth')).toBeUndefined()
  })
})

describe('file_0600', () => {
  it('round-trips into a 0700 folder and 0600 files whose names say nothing', async () => {
    const dir = join(tmp(), 'secrets')
    const st = fileSecretStore(dir, { pathIssue: noIssue })
    expect(await st.get('svc', 'acct')).toBeUndefined()
    await st.set('com.talos.app.launch-seal', 'confirmed-launch-v1', SECRET)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    const files = readdirSync(dir)
    expect(files.length).toBe(1)
    expect(files[0]).toMatch(/^[0-9a-f]{32}\.secret$/)
    expect(statSync(join(dir, files[0] as string)).mode & 0o777).toBe(0o600)
    expect(readFileSync(join(dir, files[0] as string), 'utf8')).not.toContain('s3cr3t')
    expect(await st.get('com.talos.app.launch-seal', 'confirmed-launch-v1')).toBe(SECRET)
    await st.set('com.talos.app.launch-seal', 'confirmed-launch-v1', 'second')
    expect(await st.get('com.talos.app.launch-seal', 'confirmed-launch-v1')).toBe('second')
    expect(readdirSync(dir).length).toBe(1) // no temp file left behind
    await st.delete('com.talos.app.launch-seal', 'confirmed-launch-v1')
    expect(readdirSync(dir).length).toBe(0)
    await st.delete('com.talos.app.launch-seal', 'confirmed-launch-v1')
  })
  it('refuses a folder others can open, and touches nothing in it', async () => {
    const dir = join(tmp(), 'secrets')
    mkdirSync(dir, { mode: 0o755 })
    chmodSync(dir, 0o755)
    const st = fileSecretStore(dir, { pathIssue: noIssue })
    await expect(st.set('svc', 'acct', 'v')).rejects.toMatchObject({ code: 'not_ours' })
    await expect(st.get('svc', 'acct')).rejects.toMatchObject({ code: 'not_ours' })
    expect(readdirSync(dir).length).toBe(0)
  })
  it('refuses a folder that is a link', async () => {
    const root = tmp()
    mkdirSync(join(root, 'real'), { mode: 0o700 })
    symlinkSync(join(root, 'real'), join(root, 'secrets'))
    await expect(
      fileSecretStore(join(root, 'secrets'), { pathIssue: noIssue }).set('svc', 'acct', 'v'),
    ).rejects.toMatchObject({
      code: 'not_ours',
    })
    expect(readdirSync(join(root, 'real')).length).toBe(0)
  })
  it('refuses an item file that is a link, a hard link, readable by others, or someone else’s item, and never replaces it', async () => {
    const dir = join(tmp(), 'secrets')
    const st = fileSecretStore(dir, { pathIssue: noIssue })
    await st.set('svc', 'acct', 'mine')
    const name = readdirSync(dir)[0] as string
    const path = join(dir, name)
    const good = readFileSync(path, 'utf8')

    chmodSync(path, 0o644)
    await expect(st.get('svc', 'acct')).rejects.toMatchObject({ code: 'not_ours' })
    await expect(st.set('svc', 'acct', 'x')).rejects.toMatchObject({ code: 'not_ours' })
    chmodSync(path, 0o600)

    linkSync(path, join(tmp(), 'elsewhere'))
    await expect(st.get('svc', 'acct')).rejects.toMatchObject({ code: 'not_ours' })
    rmSync(path)
    writeFileSync(path, good, { mode: 0o600 })

    const outside = join(tmp(), 'outside')
    writeFileSync(outside, good, { mode: 0o600 })
    rmSync(path)
    symlinkSync(outside, path)
    await expect(st.get('svc', 'acct')).rejects.toMatchObject({ code: 'not_ours' })
    await expect(st.set('svc', 'acct', 'x')).rejects.toMatchObject({ code: 'not_ours' })
    expect(readFileSync(outside, 'utf8')).toBe(good)
    rmSync(path)

    // a file for another (service, account) put under this item's name
    writeFileSync(path, JSON.stringify({ service: 'other', account: 'acct', value: encodeValue('x') }), { mode: 0o600 })
    await expect(st.get('svc', 'acct')).rejects.toMatchObject({ code: 'not_ours' })
  })
})

describe('pathIssue (WSL)', () => {
  // a real WSL 2 mountinfo: the ext4 root, WSLg's tmpfs, C: on 9p (drvfs), and D: moved by automount.root = /win/
  const WSL2 = [
    '61 1 8:32 / / rw,relatime - ext4 /dev/sdc rw,discard,errors=remount-ro,data=ordered',
    '70 61 0:44 / /mnt/wsl rw,relatime shared:1 - tmpfs none rw',
    '85 61 0:58 / /mnt/c rw,noatime - 9p drvfs rw,dirsync,aname=drvfs;path=C:\\;uid=1000;gid=1000,trans=virtio',
    '86 61 0:59 / /win/d rw,noatime - 9p drvfs rw,aname=drvfs;path=D:\\,trans=virtio',
    '87 61 0:60 / /mnt/My\\040Drive rw - virtiofs drvfsa rw',
  ].join('\n')
  const mounts = parseMountinfo(WSL2)

  it('a path on a Windows drive is refused wherever the drive is mounted, judged by its filesystem type', () => {
    expect(pathIssue('/mnt/c/Users/alex/.config/talos', true, mounts)).toBe('windows_drive')
    expect(pathIssue('/mnt/c', true, mounts)).toBe('windows_drive')
    expect(pathIssue('/win/d/talos/secrets', true, mounts)).toBe('windows_drive')
    expect(pathIssue('/mnt/My Drive/x', true, mounts)).toBe('windows_drive')
    expect(pathIssue('/mnt/wsl/x', true, mounts)).toBeNull()
    expect(pathIssue('/mnt/cx/y', true, mounts)).toBeNull()
    expect(pathIssue('/home/alex/.config/talos', true, mounts)).toBeNull()
    expect(pathIssue('/mnt/c/Users', false, mounts)).toBeNull()
  })
})

describe('openSecretStore', () => {
  /** No session bus socket where one is looked for, unless a test makes one. */
  const linux = (home: string, env: NodeJS.ProcessEnv, spawn: SecretSpawn) =>
    openSecretStore({ home, platform: 'linux', env, spawn, pathIssue: noIssue, runtimeDir: tmp() })
  const BUS = { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' }
  it('a remembered keyring that is down later fails every call; it never moves secrets to the file', async () => {
    const home = tmp()
    writeFileSync(join(home, 'secret-backend'), 'secret_service\n')
    const st = await linux(home, BUS, fakeSecretTool({ down: true }).spawn)
    expect(st.backend).toBe('secret_service')
    expect(isUnavailableStore(st)).toBe(true)
    await expect(st.set('svc', 'acct', 'v')).rejects.toMatchObject({ code: 'unavailable' })
    await expect(st.get('svc', 'acct')).rejects.toMatchObject({ code: 'unavailable' })
    expect(existsSync(join(home, 'secrets'))).toBe(false)
  })
})
