// `talos-app doctor` on WSL (src/doctor-wsl.ts): the distro, systemd, lingering and where the Talos folders live.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readKeepAlive, type WslProbe, wslDoctorChecks } from '../src/doctor-wsl.ts'

type Row = { level: string; name: string; detail: string }
function rows(probe: WslProbe, places = [{ name: 'Talos home', path: '/home/alex/.config/talos/app' }]): Row[] {
  const out: Row[] = []
  wslDoctorChecks((level, name, detail) => out.push({ level, name, detail }), places, probe)
  return out
}
const fast = () => ({ ok: true, ms: 12 })
const good: WslProbe = {
  wsl: true,
  distro: 'Ubuntu',
  pid1: 'systemd',
  linger: 'yes',
  keepAlive: { held: true, pid: 4242 },
  pathIssue: () => null,
  lookup: fast,
  resolvConf: 'nameserver 10.255.255.254\nnameserver 1.1.1.1\n',
  talosDistro: true,
  installedHasFallback: true,
}

describe('doctor on WSL', () => {
  test('off WSL there are no rows at all', () => {
    expect(rows({ ...good, wsl: false })).toEqual([])
  })

  test('a ready distro: every row ok, and the distro named the way Windows must start it', () => {
    const r = rows(good)
    expect(r.map((x) => x.level)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok', 'ok'])
    expect(r[0]?.detail).toContain('wsl -d Ubuntu')
  })

  test('no systemd: a warning that says how to turn it on, and no linger row it cannot answer', () => {
    const r = rows({ ...good, pid1: 'init', linger: undefined })
    const sd = r.find((x) => x.name === 'WSL systemd')
    expect(sd?.level).toBe('warn')
    expect(sd?.detail).toContain('systemd=true')
    expect(r.some((x) => x.name === 'WSL linger')).toBe(false)
  })

  test('lingering off: a warning with the command', () => {
    const r = rows({ ...good, linger: 'no' }).find((x) => x.name === 'WSL linger')
    expect(r?.level).toBe('warn')
    expect(r?.detail).toContain('loginctl enable-linger')
  })

  test('a Talos folder on a Windows drive fails, one on the Linux disk does not', () => {
    const r = rows({ ...good, pathIssue: (p) => (p.startsWith('/mnt/') ? 'windows_drive' : null) }, [
      { name: 'Talos home', path: '/home/alex/.config/talos/app' },
      { name: 'agent folder', path: '/mnt/c/Users/alex/agent' },
    ])
    expect(r.find((x) => x.name === 'Talos home location')?.level).toBe('ok')
    const agent = r.find((x) => x.name === 'agent folder location')
    expect(agent?.level).toBe('FAIL')
    expect(agent?.detail).toContain('/mnt/c/Users/alex/agent')
  })

  test('on this machine it answers without throwing, whatever it is', () => {
    expect(() => rows({})).not.toThrow()
  })

  // The owner's first Windows sign-in (2026-11-16) failed on a resolver that timed out on every name it had not cached.
  describe('WSL DNS: a real lookup of the names Claude Code needs, and the fix in one line', () => {
    const dns = (probe: WslProbe) => rows({ ...good, ...probe }).find((x) => x.name === 'WSL DNS')

    test('all three answer: ok, with the slowest time', () => {
      const r = dns({ lookup: (h) => ({ ok: true, ms: h === 'claude.ai' ? 140 : 9 }) })
      expect(r?.level).toBe('ok')
      expect(r?.detail).toBe('platform.claude.com, api.anthropic.com, claude.ai answer (slowest 140 ms)')
    })

    test('the names asked are the sign-in exchange, the API and the sign-in page', () => {
      const asked: string[] = []
      dns({ lookup: (h) => (asked.push(h), { ok: true, ms: 1 }) })
      expect(asked).toEqual(['platform.claude.com', 'api.anthropic.com', 'claude.ai'])
    })

    test("Talos's distro without the fallback yet: one restart of the distro is the fix", () => {
      const r = dns({
        lookup: (h) => (h === 'platform.claude.com' ? { ok: false, ms: 6000 } : { ok: true, ms: 5 }),
        resolvConf: 'nameserver 172.21.32.1\n',
        distro: 'talos',
      })
      expect(r?.level).toBe('warn')
      expect(r?.detail).toBe(
        'platform.claude.com did not resolve. Fix: in Windows run wsl --terminate talos; Talos starts it again with fallback DNS (1.1.1.1, 8.8.8.8).',
      )
    })

    test("Talos's distro whose installed script predates the fallback: Setup again, never a restart that changes nothing", () => {
      const r = dns({
        lookup: () => ({ ok: false, ms: 6000 }),
        resolvConf: 'nameserver 172.21.32.1\n',
        installedHasFallback: false,
      })
      expect(r?.level).toBe('FAIL')
      expect(r?.detail).toContain('run Talos Setup again')
      expect(r?.detail).not.toContain('wsl --terminate')
    })

    test('a test that runs the doctor on WSL without a lookup gets no DNS row (no network lookups in tests)', () => {
      expect(rows({ ...good, lookup: undefined }).some((x) => x.name === 'WSL DNS')).toBe(false)
    })

    test("Talos's distro with the fallback, and nothing answers: FAIL, and the network is named", () => {
      const r = dns({ lookup: () => ({ ok: false, ms: 6000 }) })
      expect(r?.level).toBe('FAIL')
      expect(r?.detail).toContain('cannot reach any DNS server')
      expect(r?.detail.split('Fix:').length).toBe(2)
    })

    test('slow counts: a name that took 1.6 s is a warning, with its time', () => {
      const r = dns({
        lookup: (h) => ({ ok: true, ms: h === 'claude.ai' ? 1600 : 5 }),
        resolvConf: 'nameserver 172.21.32.1\n',
      })
      expect(r?.level).toBe('warn')
      expect(r?.detail).toMatch(/^claude\.ai took 1600 ms\. Fix: in Windows run wsl --terminate Ubuntu;/)
    })

    test('another WSL distro (not Talos’s): the resolv.conf line to add', () => {
      const r = dns({
        lookup: () => ({ ok: false, ms: 10 }),
        talosDistro: false,
        resolvConf: 'nameserver 10.255.255.254\n',
      })
      expect(r?.level).toBe('FAIL')
      expect(r?.detail).toContain('add "nameserver 1.1.1.1" to /etc/resolv.conf')
    })
  })

  // The distro stops when nothing on Windows holds it, and the supervisor and the relay (systemd user units) stop with it.
  describe('WSL keep-alive: a Windows process that holds the distro (docs/windows/README.md)', () => {
    const row = (probe: WslProbe) => rows({ ...good, ...probe }).find((x) => x.name === 'WSL keep-alive')

    test('held: ok, naming the holder', () => {
      const r = row({ keepAlive: { held: true, pid: 4242 } })
      expect(r?.level).toBe('ok')
      expect(r?.detail).toContain('4242')
    })

    test('not held: a warning that says what stops and the one step that fixes it', () => {
      const r = row({ keepAlive: { held: false } })
      expect(r?.level).toBe('warn')
      expect(r?.detail).toContain('stops an idle distro')
      expect(r?.detail).toContain('keepalive-task.ps1')
    })

    test('a test that runs the doctor on WSL without saying who holds it gets no row (nothing is read from the machine)', () => {
      expect(rows({ ...good, keepAlive: undefined }).some((x) => x.name === 'WSL keep-alive')).toBe(false)
    })
  })

  describe('readKeepAlive: the holder the Windows task (or the distro script) left a marker for', () => {
    const dirs: string[] = []
    afterEach(() => {
      for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
    })
    type Proc = { args: string[]; ppid?: number }
    /** A fake /dev/shm and /proc: marker files by name, and each pid's argv and parent. Pid 100 is WSL's /init unless given. */
    function world(markers: Record<string, string>, procs: Record<number, Proc>) {
      const d = mkdtempSync(join(tmpdir(), 'talos-keepalive-'))
      dirs.push(d)
      const shm = join(d, 'shm')
      mkdirSync(shm)
      for (const [name, body] of Object.entries(markers)) writeFileSync(join(shm, name), body)
      const all: Record<number, Proc> = { 100: { args: ['/init'], ppid: 1 }, ...procs }
      for (const [pid, p] of Object.entries(all)) {
        mkdirSync(join(d, 'proc', pid), { recursive: true })
        writeFileSync(join(d, 'proc', pid, 'cmdline'), `${p.args.join('\0')}\0`)
        writeFileSync(
          join(d, 'proc', pid, 'stat'),
          `${pid} (${p.args[0]?.split('/').pop()}) S ${p.ppid ?? 100} 0 0 0\n`,
        )
      }
      return { shm, proc: join(d, 'proc') }
    }
    /** Who owns what: the marker files, and the processes (by pid). */
    const owners = (file: number, procOwner: Record<number, number>, self = 1000) => ({
      self,
      uidOf: (path: string) => (path.includes('/shm/') ? file : (procOwner[Number(path.split('/').at(-1))] ?? file)),
    })
    const SLEEP: Proc = { args: ['sleep', 'infinity'] }

    test('a marker whose pid is a live sleep infinity under WSL’s /init, owned by the same user: held', () => {
      const w = world({ 'talos-keepalive-1000.pid': '77\n' }, { 77: SLEEP })
      expect(readKeepAlive(w.shm, w.proc, owners(1000, { 77: 1000 }))).toEqual({ held: true, pid: 77 })
    })

    test('the task writes its trigger after the pid, and the reading carries it (R1-7)', () => {
      const w = world({ 'talos-keepalive-1000.pid': '77 startup\n' }, { 77: SLEEP })
      expect(readKeepAlive(w.shm, w.proc, owners(1000, { 77: 1000 }))).toEqual({
        held: true,
        pid: 77,
        trigger: 'startup',
      })
      const odd = world({ 'talos-keepalive-1000.pid': '77 whatever\n' }, { 77: SLEEP })
      expect(readKeepAlive(odd.shm, odd.proc, owners(1000, { 77: 1000 }))).toEqual({ held: true, pid: 77 })
    })

    test('the distro script’s own hold counts too: root’s marker, root’s process', () => {
      const w = world(
        { 'talos-keepalive-0.pid': '88\n' },
        { 88: { args: ['bash', '/opt/talos-wsl/talos-wsl.sh', 'hold'] } },
      )
      expect(readKeepAlive(w.shm, w.proc, owners(0, { 88: 0 }))).toEqual({ held: true, pid: 88 })
    })

    test('a marker whose file belongs to someone else than the process it names: not held (R1-5)', () => {
      const w = world({ 'talos-keepalive-1000.pid': '77\n' }, { 77: SLEEP })
      expect(readKeepAlive(w.shm, w.proc, owners(1000, { 77: 0 }))).toEqual({ held: false })
    })

    test('a marker of a user who is neither root nor this one: not held (R1-5)', () => {
      const w = world({ 'talos-keepalive-2000.pid': '77\n' }, { 77: SLEEP })
      expect(readKeepAlive(w.shm, w.proc, owners(2000, { 77: 2000 }))).toEqual({ held: false })
    })

    test('a sleep infinity that is not a child of WSL’s /init (a reused pid, someone’s own shell): not held (R1-5)', () => {
      const w = world(
        { 'talos-keepalive-1000.pid': '77\n' },
        { 50: { args: ['bash'] }, 77: { args: ['sleep', 'infinity'], ppid: 50 } },
      )
      expect(readKeepAlive(w.shm, w.proc, owners(1000, { 77: 1000 }))).toEqual({ held: false })
    })

    test('a marker left from before a restart (its pid is gone, or is another program now): not held', () => {
      const gone = world({ 'talos-keepalive-1000.pid': '77\n' }, {})
      expect(readKeepAlive(gone.shm, gone.proc, owners(1000, {}))).toEqual({ held: false })
      const reused = world({ 'talos-keepalive-1000.pid': '77\n' }, { 77: { args: ['vim', 'notes.txt'] } })
      expect(readKeepAlive(reused.shm, reused.proc, owners(1000, { 77: 1000 }))).toEqual({ held: false })
    })

    test('no marker, a junk marker, or no /dev/shm at all: not held, never a throw', () => {
      expect(readKeepAlive(world({}, {}).shm, '/nonexistent')).toEqual({ held: false })
      const junk = world({ 'talos-keepalive-1.pid': 'not a pid' }, {})
      expect(readKeepAlive(junk.shm, junk.proc)).toEqual({ held: false })
      expect(readKeepAlive('/nonexistent', '/nonexistent')).toEqual({ held: false })
    })
  })
})
