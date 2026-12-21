// Windows step 1 (docs/WINDOWS-PLAN.md section 8): the setup that runs inside the `talos` WSL distro, as root. These run the
// real script against a scratch root (TALOS_WSL_ROOT), so what it writes to /etc is checked here, on Linux, without a distro.
// mount and umount are stand-ins that record what they were asked (TALOS_WSL_MOUNT / TALOS_WSL_UMOUNT) and change the
// scratch /proc/mounts as the real ones would (a tmpfs mounted is listed, an unmount takes the top mount there and, lazily,
// what sits under it), so what the script checks after its own mounts is checked against what they did. wslinfo is one too.
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PGP_EVEN_WORDS, PGP_ODD_WORDS } from '../packages/protocol/src/pgp-words.ts'
import { ROOT } from './size-report.ts'

const SCRIPT = join(ROOT, 'apps', 'windows', 'distro', 'talos-wsl.sh')
// Tests marked with this run on Linux only (the distro is Linux). On macOS two things differ: talos-wsl.sh's status and stop
// path call GNU `timeout`, which macOS lacks, so each `timeout 3 runuser ...` and `timeout 5 systemctl ...` fails before the
// stand-ins run; and tmpdir() is under /var, a link to /private/var, so installDefaults()'s claude_path is not its own real
// path and launch.py refuses it as unapprovable.
const linuxOnly = process.platform !== 'linux'
let root: string
let bin: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'talos-wsl-'))
  mkdirSync(join(root, 'etc'))
  bin = join(root, '.bin')
  mkdirSync(bin)
  // MOUNT_FAILS fails every mount, PRIVATE_FAILS only --make-*private, UMOUNT_FAILS every unmount
  writeFileSync(join(bin, 'fake-mount'), FAKE_MOUNT, { mode: 0o755 })
  writeFileSync(join(bin, 'fake-umount'), FAKE_UMOUNT, { mode: 0o755 })
  writeFileSync(join(bin, 'fake-wslinfo'), '#!/bin/sh\necho "${NETMODE-nat}"\n', { mode: 0o755 })
})
const FAKE_MOUNT = [
  '#!/bin/sh',
  'printf "mount %s\\n" "$*" >> "$FAKE_ROOT/.calls"',
  '[ -z "$MOUNT_FAILS" ] || exit 1',
  'case "$1" in --make-*) [ -z "$PRIVATE_FAILS" ] || exit 1; exit 0 ;; esac',
  // MOUNT_FAIL_RO: only a read-only mount fails (so putting the read-write one back works)
  'case "$4" in ro,*) [ -z "$MOUNT_FAIL_RO" ] || exit 1 ;; esac',
  // mount -t tmpfs -o OPTS SOURCE TARGET: listed, as the kernel would
  'if [ "$2" = tmpfs ] && [ -f "$FAKE_ROOT/proc/mounts" ]; then',
  '  printf "%s %s tmpfs rw 0 0\\n" "$5" "${6#"$FAKE_ROOT"}" >> "$FAKE_ROOT/proc/mounts"',
  'fi',
  '',
].join('\n')
const FAKE_UMOUNT = [
  '#!/bin/sh',
  'printf "umount %s\\n" "$*" >> "$FAKE_ROOT/.calls"',
  '[ -z "$UMOUNT_FAILS" ] || exit 1',
  'lazy=0; if [ "$1" = -l ]; then lazy=1; shift; fi',
  'm="$FAKE_ROOT/proc/mounts"; [ -f "$m" ] || exit 0',
  // the top mount at the target goes; a lazy unmount takes what sits under it too
  'awk -v t="${1#"$FAKE_ROOT"}" -v lazy=$lazy \'{ l[NR] = $0; p[NR] = $2; if ($2 == t) top = NR }',
  '  END { for (i = 1; i <= NR; i++) if (i != top && !(lazy && index(p[i], t "/") == 1)) print l[i] }\' "$m" > "$m.x"',
  'mv "$m.x" "$m"',
  '',
].join('\n')
afterEach(() => rmSync(root, { recursive: true, force: true }))

const baseEnv = (): Record<string, string> => ({
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  TALOS_WSL_ROOT: root,
  TALOS_WSL_UID: '1000',
  TALOS_WSL_GID: '1000',
  TALOS_WSL_MOUNT: join(bin, 'fake-mount'),
  TALOS_WSL_UMOUNT: join(bin, 'fake-umount'),
  TALOS_WSL_WSLINFO: join(bin, 'fake-wslinfo'),
  FAKE_ROOT: root,
  // the distro "started" after any wsl.conf a test writes, so what it says counts as applied
  TALOS_WSL_STARTED: String(Math.floor(Date.now() / 1000) + 3600),
})
function runWith(env: Record<string, string>, ...args: string[]) {
  const r = spawnSync('bash', [SCRIPT, ...args], { env: { ...baseEnv(), ...env }, encoding: 'utf8' })
  return { code: r.status, out: r.stdout, err: r.stderr }
}
const run = (...args: string[]) => runWith({}, ...args)
const etc = (f: string) => readFileSync(join(root, 'etc', f), 'utf8')
const calls = () =>
  existsSync(join(root, '.calls')) ? readFileSync(join(root, '.calls'), 'utf8').trim().split('\n') : []
const fstabLines = () =>
  existsSync(join(root, 'etc', 'fstab'))
    ? etc('fstab')
        .split('\n')
        .filter((l) => l.includes('drvfs'))
    : []
const lastLine = (out: string) => out.trim().split('\n').at(-1)

describe('wsl.conf', () => {
  it('turns interop and automount off, systemd on, mounts what fstab lists, and logs in as talos', () => {
    expect(run('wsl-conf').code).toBe(0)
    const conf = etc('wsl.conf')
    for (const line of [
      '[boot]',
      'systemd=true',
      '[user]',
      'default=talos',
      '[interop]',
      'enabled=false',
      'appendWindowsPath=false',
      '[automount]',
      'mountFsTab=true',
    ])
      expect(conf.split('\n')).toContain(line)
    expect(conf).toMatch(/\[interop\]\nenabled=false/)
    expect(conf).toMatch(/\[automount\]\nenabled=false/)
  })

  it('keeps a wsl.conf it did not write, as a backup, and is a no-op the second time', () => {
    writeFileSync(join(root, 'etc', 'wsl.conf'), '[network]\nhostname=mine\n')
    expect(run('wsl-conf').code).toBe(0)
    expect(readFileSync(join(root, 'etc', 'wsl.conf.before-talos'), 'utf8')).toBe('[network]\nhostname=mine\n')
    const first = etc('wsl.conf')
    const again = run('wsl-conf')
    expect(again.code).toBe(0)
    expect(again.out).toContain('already')
    expect(etc('wsl.conf')).toBe(first)
  })
})

describe('isolation from Windows (R1-3, R2-1, R2-2, R2-4, R2-9: interop, drives, WSLg, the shared /mnt/wsl, networking)', () => {
  const ROOTFS = '/dev/sdc / ext4 rw,relatime 0 0\n'
  const SHARED_WSL = 'none /mnt/wsl tmpfs rw,relatime 0 0\n'
  const PRIVATE_WSL = 'talos-private /mnt/wsl tmpfs rw,relatime,size=64k,mode=755 0 0\n'
  const WSLG =
    'none /mnt/wslg tmpfs rw 0 0\n/dev/sdd /mnt/wslg/distro ext4 ro 0 0\nnone /mnt/wslg/run/user/1000 tmpfs rw 0 0\n' +
    'none /tmp/.X11-unix tmpfs ro 0 0\n'
  const mounts = () => readFileSync(join(root, 'proc', 'mounts'), 'utf8')
  function proc(o: { interop?: boolean; mounts?: string; wsl?: string; wslFile?: string } = {}) {
    rmSync(join(root, 'proc'), { recursive: true, force: true })
    rmSync(join(root, 'mnt'), { recursive: true, force: true })
    mkdirSync(join(root, 'proc', 'sys', 'fs', 'binfmt_misc'), { recursive: true })
    // interop: wsl.conf leaves it on (and WSL's entry is there); otherwise wsl.conf turns it off, as `wsl-conf` writes it
    writeFileSync(join(root, 'etc', 'wsl.conf'), o.interop ? '[boot]\nsystemd=true\n' : '[interop]\nenabled = False\n')
    if (o.interop) writeFileSync(join(root, 'proc', 'sys', 'fs', 'binfmt_misc', 'WSLInterop'), 'enabled\n')
    writeFileSync(join(root, 'proc', 'mounts'), ROOTFS + (o.wsl ?? PRIVATE_WSL) + (o.mounts ?? ''))
    mkdirSync(join(root, 'mnt', 'wsl'), { recursive: true })
    if (o.wslFile) writeFileSync(join(root, 'mnt', 'wsl', o.wslFile), 'x\n')
  }

  it('passes with all of them off (an empty /mnt/c folder is not a mount; a share at /mnt/win is fine)', () => {
    // with protected folders on record and ordinary shares mounted (found live: that made it exit 1 with no word)
    run('protect-add', 'C:\\Users\\alex\\Projects\\talos-app')
    proc({
      mounts:
        'C:\\134Users\\134alex\\134Projects\\134atlas /mnt/win/atlas 9p rw,aname=drvfs 0 0\n' +
        'C:\\134Users\\134alex\\134Projects\\134notes /mnt/win/notes 9p rw,aname=drvfs 0 0\n',
    })
    mkdirSync(join(root, 'mnt', 'c'), { recursive: true })
    const r = run('isolation')
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
  })

  it('fails on interop, a mounted drive, any WSLg mount, the shared /mnt/wsl, mirrored networking, and says which', () => {
    const fails = (o: Parameters<typeof proc>[0], says: string, env: Record<string, string> = {}) => {
      proc(o)
      const r = runWith(env, 'isolation')
      expect(r.code, says).toBe(1)
      expect(r.err, says).toContain(says)
    }
    fails({ interop: true }, 'interop')
    fails({ mounts: 'C:\\134 /mnt/c 9p rw,noatime,aname=drvfs 0 0\n' }, '/mnt/c')
    fails({ mounts: 'none /mnt/wslg tmpfs rw 0 0\n' }, 'WSLg')
    fails({ mounts: 'none /mnt/wslg/run/user/1000 tmpfs rw 0 0\n' }, 'WSLg')
    fails({ mounts: '/dev/sdc /tmp/.X11-unix ext4 ro 0 0\n' }, 'WSLg')
    fails({ wsl: SHARED_WSL }, 'every distro shares')
    fails({ wslFile: 'docker-desktop-bind-mounts' }, 'more than')
    // R2-9: WSL's networking, at every check, not only at install
    fails({}, 'mirrored', { NETMODE: 'mirrored' })
    fails({}, 'cannot tell', { NETMODE: '' })
  })

  it("interop is what wsl.conf says, as WSL applied it at the distro's start; WSL's binfmt entry is no sign", () => {
    // WSL registers its .exe entry at start even with interop off (found live): with wsl.conf turning it off, it passes
    proc()
    writeFileSync(join(root, 'proc', 'sys', 'fs', 'binfmt_misc', 'WSLInterop'), 'enabled\n')
    writeFileSync(join(root, 'proc', 'sys', 'fs', 'binfmt_misc', 'WSLInterop-late'), 'enabled\n')
    expect(run('isolation').code).toBe(0)
    // a wsl.conf that says enabled=true last, or has no [interop] off at all, is interop on
    writeFileSync(join(root, 'etc', 'wsl.conf'), '[interop]\nenabled=false\n[interop]\nenabled=true\n')
    expect(run('isolation').err).toContain('interop is on')
    writeFileSync(join(root, 'etc', 'wsl.conf'), '[automount]\nenabled=false\n')
    expect(run('isolation').err).toContain('does not turn it off')
    // turned off, but after this start of the distro: not applied yet
    writeFileSync(join(root, 'etc', 'wsl.conf'), '[interop]\nenabled=false\n')
    expect(runWith({ TALOS_WSL_STARTED: '1000' }, 'isolation').err).toContain('counts only from its next start')
  })

  it("passes from a working directory the caller cannot read (found live: as talos from root's home it ended silently)", () => {
    proc()
    const dark = join(root, 'dark')
    mkdirSync(dark)
    // in it, then shut to everyone: as talos in root's home (0700)
    const r = spawnSync(
      'bash',
      ['-c', 'cd "$1" && chmod 0 . && bash "$2" isolation; s=$?; chmod 755 "$1"; exit $s', 'x', dark, SCRIPT],
      {
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          TALOS_WSL_ROOT: root,
          TALOS_WSL_WSLINFO: join(bin, 'fake-wslinfo'),
          TALOS_WSL_STARTED: String(Math.floor(Date.now() / 1000) + 3600),
        },
        encoding: 'utf8',
      },
    )
    // macOS's bash warns about the unreadable folder itself as it starts, before the script runs ("shell-init: error
    // retrieving current directory: getcwd ...", "chdir: error retrieving current directory ..."): those lines are bash's,
    // not the script's. Nothing else may be there.
    const own = r.stderr
      .split('\n')
      .filter(
        (l) =>
          l !== '' &&
          !/^(shell-init|chdir|job-working-directory): error retrieving current directory: getcwd/.test(
            l.replace(/^\S*bash(: line \d+)?: /, ''),
          ),
      )
    expect(own).toEqual([])
    expect(r.status).toBe(0)
  })

  it("isolate-mounts never takes out or changes WSL's interop entry: it is one for the whole VM, the owner's other distros' too (R4-2)", () => {
    proc({ wsl: SHARED_WSL, mounts: WSLG })
    const bf = join(root, 'proc', 'sys', 'fs', 'binfmt_misc')
    writeFileSync(join(bf, 'register'), '')
    writeFileSync(join(bf, 'WSLInterop'), 'enabled\n')
    expect(run('isolate-mounts').code).toBe(0)
    expect(readFileSync(join(bf, 'WSLInterop'), 'utf8')).toBe('enabled\n')
    // there, it is left alone: nothing registered over it
    expect(readFileSync(join(bf, 'register'), 'utf8')).toBe('')
    // the script's only write under binfmt_misc is to `register`, and nothing writes the -1 that takes an entry out
    const script = readFileSync(SCRIPT, 'utf8')
    expect(script).not.toMatch(/>\s*"?\$?[^\s]*binfmt_misc/)
    expect([...script.matchAll(/>\s*"\$d\/([^"]*)"/g)].map((m) => m[1])).toEqual(['register'])
    expect(script).not.toMatch(/echo -1|printf[^\n]*-1/)
  })

  it("gives the interop entry back when WSL took it out at this distro's start (the other distros' .exe files)", () => {
    proc({ wsl: SHARED_WSL, mounts: WSLG })
    const bf = join(root, 'proc', 'sys', 'fs', 'binfmt_misc')
    writeFileSync(join(bf, 'register'), '')
    expect(run('isolate-mounts').code).toBe(0)
    // exactly as WSL's own systemd-binfmt drop-in registers it
    expect(readFileSync(join(bf, 'register'), 'utf8')).toBe(':WSLInterop:M::MZ::/init:P\n')
  })

  it('give-back-interop does the same on its own (uninstall.ps1 runs it before it stops the distro)', () => {
    const bf = join(root, 'proc', 'sys', 'fs', 'binfmt_misc')
    mkdirSync(bf, { recursive: true })
    writeFileSync(join(bf, 'register'), '')
    expect(run('give-back-interop').code).toBe(0)
    expect(readFileSync(join(bf, 'register'), 'utf8')).toBe(':WSLInterop:M::MZ::/init:P\n')
    writeFileSync(join(bf, 'register'), '')
    writeFileSync(join(bf, 'WSLInterop'), 'enabled\n')
    expect(run('give-back-interop').code).toBe(0)
    expect(readFileSync(join(bf, 'register'), 'utf8')).toBe('')
  })

  it('reads wsl.conf as WSL does: the last `enabled` wins, and only a literal false is off (R4-6)', () => {
    const conf = (text: string) => {
      proc()
      writeFileSync(join(root, 'etc', 'wsl.conf'), text)
      return run('isolation').code
    }
    expect(conf('[interop]\nenabled = false   # Talos\n')).toBe(0)
    expect(conf('[interop]\nenabled=FALSE\n')).toBe(0)
    expect(conf('[interop]\nenabled=true\nenabled=false\n')).toBe(0)
    for (const on of [
      'enabled=1',
      'enabled=0',
      'enabled=yes',
      'enabled=no',
      'enabled=fasle',
      'appendWindowsPath=false',
    ])
      expect(conf(`[interop]\n${on}\n`), on).toBe(1)
    expect(conf('[interop]\nenabled=false\n[interop]\nenabled=1\n')).toBe(1)
    expect(conf('[automount]\nenabled=false\n[interop]\n')).toBe(1)
    // only a # comment is cut, and spaces only around the key and the value (R5-1)
    expect(conf('[ interop ]\n  enabled   =   false  \n')).toBe(0)
    for (const on of ['en abled=false', 'enabled=fal se', 'enabled=false;x', 'enabled=false ; x'])
      expect(conf(`[interop]\n${on}\n`), on).toBe(1)
  })

  it('takes only /proc/mounts as proof of the private /mnt/wsl, never a file in it (R2-4)', () => {
    // the mark file of the round 1 version, in the shared /mnt/wsl: not proof
    proc({ wsl: SHARED_WSL, wslFile: '.talos-private' })
    expect(run('isolation').err).toContain('every distro shares')
    // the private tmpfs, then the shared one mounted over it again: what is on top counts
    proc({ wsl: PRIVATE_WSL + SHARED_WSL })
    expect(run('isolation').err).toContain('every distro shares')
    // a tmpfs that only calls itself talos-private but is not a tmpfs
    proc({ wsl: 'talos-private /mnt/wsl ext4 rw 0 0\n' })
    expect(run('isolation').err).toContain('every distro shares')
  })

  it('isolate-mounts makes every mount private, the parents first, before it unmounts or covers any (R2-1)', () => {
    proc({ wsl: SHARED_WSL, mounts: WSLG })
    // WSL's /etc/resolv.conf is a link to /mnt/wsl/resolv.conf (found live on Titan)
    writeFileSync(
      join(root, 'mnt', 'wsl', 'resolv.conf'),
      '# This file was automatically generated by WSL\nnameserver 10.255.255.254\nsearch lan\noptions edns0\n',
    )
    const r = run('isolate-mounts')
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    const c = calls()
    const at = (call: string) => {
      const i = c.indexOf(call)
      expect(i, call).toBeGreaterThanOrEqual(0)
      return i
    }
    const firstUnmount = c.findIndex((l) => l.startsWith('umount'))
    // an unmount propagates through its PARENT's peer group: /mnt/wslg is private before any of its children goes
    for (const m of ['/mnt/wslg', '/mnt/wslg/distro', '/mnt/wslg/run/user/1000', '/tmp/.X11-unix'])
      expect(at(`mount --make-rprivate ${root}${m}`), m).toBeLessThan(firstUnmount)
    expect(at(`mount --make-rprivate ${root}/mnt/wslg`)).toBeLessThan(
      at(`mount --make-rprivate ${root}/mnt/wslg/distro`),
    )
    // deepest first, so no parent is busy
    expect(at(`umount -l ${root}/mnt/wslg/run/user/1000`)).toBeLessThan(at(`umount -l ${root}/mnt/wslg`))
    // /mnt/wsl: private, unmounted, then the private tmpfs, made private too
    const tmpfs = at(`mount -t tmpfs -o size=64k,mode=755 talos-private ${root}/mnt/wsl`)
    expect(at(`mount --make-rprivate ${root}/mnt/wsl`)).toBeLessThan(at(`umount -l ${root}/mnt/wsl`))
    expect(at(`umount -l ${root}/mnt/wsl`)).toBeLessThan(tmpfs)
    expect(tmpfs).toBeLessThan(at(`mount --make-private ${root}/mnt/wsl`))
    // what is mounted now, as the check after it read it: no WSLg, the private /mnt/wsl on top
    expect(mounts()).not.toMatch(/wslg|X11/)
    expect(mounts().trim().split('\n').at(-1)).toMatch(/^talos-private \/mnt\/wsl tmpfs /)
    expect(lastLine(r.out)).toMatch(/^isolated from Windows: /)
    // no default route in this test: the public fallbacks only
    expect(readFileSync(join(root, 'mnt', 'wsl', 'resolv.conf'), 'utf8')).toBe(
      'nameserver 10.255.255.254\nsearch lan\nnameserver 1.1.1.1\nnameserver 8.8.8.8\noptions timeout:2 attempts:2\n',
    )
    // the second time there is nothing to do
    rmSync(join(root, '.calls'))
    expect(run('isolate-mounts').code).toBe(0)
    expect(calls()).toEqual([])
  })

  it("isolate-mounts adds WSL's NAT gateway as a second nameserver, the tunnel first, so a dead tunnel does not cut the relay", () => {
    proc({ wsl: SHARED_WSL })
    writeFileSync(join(root, 'mnt', 'wsl', 'resolv.conf'), 'nameserver 10.255.255.254\nsearch lan\n')
    // the route table as the kernel writes it: the default route via 172.21.32.1 (little-endian hex 01 20 15 AC; in
    // lowercase here, which is read the same)
    mkdirSync(join(root, 'proc', 'net'), { recursive: true })
    writeFileSync(
      join(root, 'proc', 'net', 'route'),
      'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n' +
        'eth0\t00000000\t012015ac\t0003\t0\t0\t0\t00000000\t0\t0\t0\n' +
        'eth0\t002015AC\t00000000\t0001\t0\t0\t0\t00F0FFFF\t0\t0\t0\n',
    )
    const r = run('isolate-mounts')
    expect(r.code, r.err).toBe(0)
    // glibc reads three nameservers: the tunnel, the gateway, then one public resolver
    expect(readFileSync(join(root, 'mnt', 'wsl', 'resolv.conf'), 'utf8')).toBe(
      'nameserver 10.255.255.254\nsearch lan\nnameserver 172.21.32.1\nnameserver 1.1.1.1\noptions timeout:2 attempts:2\n',
    )
    expect(lastLine(r.out)).toMatch(/^isolated from Windows: /)
  })

  it('isolate-mounts takes the default route with the lowest metric, as the kernel does (a VPN listed first)', () => {
    proc({ wsl: SHARED_WSL })
    writeFileSync(join(root, 'mnt', 'wsl', 'resolv.conf'), 'nameserver 10.255.255.254\n')
    mkdirSync(join(root, 'proc', 'net'), { recursive: true })
    writeFileSync(
      join(root, 'proc', 'net', 'route'),
      'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\n' +
        'tun0\t00000000\t0100080A\t0003\t0\t0\t50\t00000000\n' +
        'eth0\t00000000\t012015AC\t0003\t0\t0\t0\t00000000\n',
    )
    expect(run('isolate-mounts').code).toBe(0)
    expect(readFileSync(join(root, 'mnt', 'wsl', 'resolv.conf'), 'utf8')).toBe(
      'nameserver 10.255.255.254\nnameserver 172.21.32.1\nnameserver 1.1.1.1\noptions timeout:2 attempts:2\n',
    )
  })

  // Titan, 2026-11-16: WSL named only the NAT gateway (dnsTunneling off), and the gateway timed out on every name it had
  // not cached; the owner's first sign-in failed on it. Public resolvers that do not go through Windows come after it.
  it('isolate-mounts adds public resolvers after WSL’s own, and never names one twice (when WSL already names the gateway, or there is no default route)', () => {
    for (const [conf, route, want] of [
      [
        'nameserver 172.21.32.1\n',
        'Iface\tDestination\tGateway\neth0\t00000000\t012015AC\n',
        'nameserver 172.21.32.1\nnameserver 1.1.1.1\nnameserver 8.8.8.8\n',
      ],
      [
        'nameserver 172.21.32.1 \n',
        'Iface\tDestination\tGateway\neth0\t00000000\t012015ac\n',
        'nameserver 172.21.32.1\nnameserver 1.1.1.1\nnameserver 8.8.8.8\n',
      ],
      [
        'nameserver 10.255.255.254\n',
        'Iface\tDestination\tGateway\neth0\t002015AC\t00000000\n',
        'nameserver 10.255.255.254\nnameserver 1.1.1.1\nnameserver 8.8.8.8\n',
      ],
      // a network whose own resolver is already a public one: named once, and the list still stops at three
      [
        'nameserver 1.1.1.1\nsearch corp.example\n',
        'Iface\tDestination\tGateway\neth0\t00000000\t012015AC\n',
        'nameserver 1.1.1.1\nsearch corp.example\nnameserver 172.21.32.1\nnameserver 8.8.8.8\n',
      ],
      // a nameserver line with no address takes no place (Opus review on d516bae0)
      [
        'nameserver \nnameserver 10.255.255.254\n',
        'Iface\tDestination\tGateway\neth0\t002015AC\t00000000\n',
        'nameserver 10.255.255.254\nnameserver 1.1.1.1\nnameserver 8.8.8.8\n',
      ],
    ] as const) {
      proc({ wsl: SHARED_WSL })
      writeFileSync(join(root, 'mnt', 'wsl', 'resolv.conf'), conf)
      mkdirSync(join(root, 'proc', 'net'), { recursive: true })
      writeFileSync(join(root, 'proc', 'net', 'route'), route)
      expect(run('isolate-mounts').code).toBe(0)
      expect(readFileSync(join(root, 'mnt', 'wsl', 'resolv.conf'), 'utf8')).toBe(
        `${want}options timeout:2 attempts:2\n`,
      )
    }
  })

  it('isolate-mounts unmounts nothing if a mount cannot be made private, and fails (R2-1)', () => {
    proc({ wsl: SHARED_WSL, mounts: WSLG })
    const r = runWith({ PRIVATE_FAILS: '1' }, 'isolate-mounts')
    expect(r.code).toBe(1)
    expect(r.err).toContain('could not make /mnt/wslg private; nothing was unmounted')
    expect(calls().filter((l) => l.startsWith('umount') || l.startsWith('mount -t'))).toEqual([])
  })

  it('isolate-mounts fails when the check after it still finds something (interop here), so the boot unit fails', () => {
    proc({ interop: true, wsl: SHARED_WSL, mounts: WSLG })
    const r = run('isolate-mounts')
    expect(r.code).toBe(1)
    expect(r.err).toContain('interop is on')
  })

  it("the boot units: isolation after WSL's own WSLg setup, and talos's user manager only after it (R2-2)", () => {
    const [isolate, gate] = run('units').out.split('----\n') as [string, string]
    const after = /^After=(.*)$/m.exec(isolate)?.[1]?.split(' ') ?? []
    // tmpfiles recreates /tmp/.X11-unix and WSL's generated wslg.service binds WSLg there again: both come first
    for (const u of ['systemd-tmpfiles-setup.service', 'wslg.service', 'tmp.mount', 'local-fs.target'])
      expect(after, u).toContain(u)
    expect(isolate).toMatch(/^Before=.*systemd-user-sessions\.service/m)
    expect(isolate).toContain('ExecStart=/opt/talos-wsl/talos-wsl.sh isolate-mounts')
    // the user manager (the supervisor runs in it) needs the unit to have succeeded, and checks isolation itself, as root
    expect(gate).toMatch(/^Requires=talos-isolate\.service$/m)
    expect(gate).toMatch(/^After=talos-isolate\.service$/m)
    expect(gate).toMatch(/^ExecStartPre=\+\/opt\/talos-wsl\/talos-wsl\.sh isolation$/m)
  })

  it('logins as talos are refused while isolation is broken; root still gets in (R3-2)', () => {
    const login = run('units').out.split('----\n')[2] ?? ''
    expect(login).toContain('if [ "$(id -u)" != 0 ] && ! /opt/talos-wsl/talos-wsl.sh isolation')
    expect(login).toMatch(/\n {2}exit 1\n/)
  })

  it('hold, what the keep-alive runs, ends at once and says why when isolation is broken (R3-2, R3-7)', () => {
    proc({ interop: true })
    const r = run('hold')
    expect(r.code).toBe(1)
    expect(r.err).toContain('refused: talos-wsl: interop is on')
  })

  it('hold keeps checking while it holds, and ends saying why once isolation breaks (R4-8)', async () => {
    proc()
    const { spawn } = await import('node:child_process')
    const child = spawn('bash', [SCRIPT, 'hold'], {
      env: { ...baseEnv(), TALOS_WSL_HOLD_CHECK_S: '0.2' },
    })
    let err = ''
    child.stderr.on('data', (d) => {
      err += String(d)
    })
    const ended = new Promise<number | null>((r) => child.on('exit', (code) => r(code)))
    await new Promise((r) => setTimeout(r, 600))
    expect(child.exitCode).toBeNull() // still holding
    mkdirSync(join(root, 'mnt', 'c'), { recursive: true })
    writeFileSync(
      join(root, 'proc', 'mounts'),
      `${readFileSync(join(root, 'proc', 'mounts'), 'utf8')}C:\\134 /mnt/c 9p rw 0 0\n`,
    )
    expect(await ended).toBe(1)
    expect(err).toContain('refused: talos-wsl: Windows drives are mounted: /mnt/c')
  })

  it('hold writes its pid to the keep-alive marker the doctor reads, while it holds', async () => {
    proc()
    mkdirSync(join(root, 'dev', 'shm'), { recursive: true })
    const { spawn } = await import('node:child_process')
    const child = spawn('bash', [SCRIPT, 'hold'], { env: { ...baseEnv(), TALOS_WSL_HOLD_CHECK_S: '0.2' } })
    const marker = join(root, 'dev', 'shm', `talos-keepalive-${process.getuid?.() ?? 0}.pid`)
    let said = ''
    for (let i = 0; i < 50 && said === ''; i++) {
      await new Promise((r) => setTimeout(r, 40))
      try {
        said = readFileSync(marker, 'utf8').trim()
      } catch {}
    }
    child.kill('SIGKILL')
    expect(said).toBe(String(child.pid))
  })

  it('run -- <command> runs it only while isolated; a shell through the login check is refused while broken (R4-1, R4-5)', () => {
    proc()
    const ok = run('run', '--', 'sh', '-c', 'echo ran')
    expect(ok.code).toBe(0)
    expect(ok.out).toBe('ran\n')
    proc({ interop: true })
    const no = run('run', '--', 'sh', '-c', 'echo ran')
    expect(no.code).toBe(1)
    expect(no.out).toBe('')
    expect(no.err).toContain('refused: talos-wsl: interop is on')
    // the login check itself, sourced by a shell as /etc/profile.d would be, pointed at this script
    const parts = run('units').out.split('----\n')
    const login = (parts[2] ?? '').replaceAll('/opt/talos-wsl/talos-wsl.sh', `bash ${SCRIPT}`)
    writeFileSync(join(root, 'login.sh'), login)
    const shell = (env: Record<string, string>) =>
      spawnSync('bash', ['-c', `. "${join(root, 'login.sh')}"; echo "a shell"`], {
        env: { ...baseEnv(), ...env },
        encoding: 'utf8',
      })
    const refusedShell = shell({})
    expect(refusedShell.status).toBe(1)
    expect(refusedShell.stdout).toBe('')
    expect(refusedShell.stderr).toContain('does not let you in')
    proc()
    expect(shell({}).stdout).toBe('a shell\n')
    // claude, as Windows starts it (no login shell): the wrapper itself, run, pointed at this script (R5-3)
    const home = join(root, 'home-talos')
    mkdirSync(join(home, '.local', 'bin'), { recursive: true })
    writeFileSync(join(home, '.local', 'bin', 'claude'), '#!/bin/sh\necho "the real claude: $*"\n', { mode: 0o755 })
    writeFileSync(join(root, 'claude'), (parts[3] ?? '').replaceAll('/opt/talos-wsl/talos-wsl.sh', `bash ${SCRIPT}`), {
      mode: 0o755,
    })
    const claude = () =>
      spawnSync(join(root, 'claude'), ['--version'], { env: { ...baseEnv(), HOME: home }, encoding: 'utf8' })
    expect(claude().stdout).toBe('the real claude: --version\n')
    proc({ interop: true })
    const shut = claude()
    expect(shut.status).toBe(1)
    expect(shut.stdout).toBe('')
    expect(shut.stderr).toContain('refused: talos-wsl: interop is on')
    // root-setup puts it at /usr/local/bin/claude, written by root (put_unit) and 755
    const sh = readFileSync(SCRIPT, 'utf8')
    expect(sh).toContain('put_unit claude_wrapper /usr/local/bin/claude')
    expect(sh).toContain('chmod 755 /usr/local/bin/claude')
  })

  it('says what it is not cut off from: the localhost of the other WSL distros (R3-3)', () => {
    proc()
    expect(run('isolation').out).toContain("localhost is still shared with this PC's other WSL distros")
  })
})

describe('a Windows folder for a thread', () => {
  it('keeps the share lock under run/ (cleared at every distro start), refuses a live holder, takes over a dead one', () => {
    const lock = join(root, 'run', 'talos-wsl', 'folders.lock')
    mkdirSync(lock, { recursive: true })
    // this test process is alive: its pid in the lock means a change is running
    writeFileSync(join(lock, 'pid'), `${process.pid}\n`)
    const refused = run('folder-add', 'D:/Work/atlas')
    expect({ code: refused.code, err: refused.err.includes('in progress'), shares: fstabLines() }).toEqual({
      code: 1,
      err: true,
      shares: [],
    })
    // a holder that is gone (a pid no process has) is taken over, and the lock is gone again afterwards
    writeFileSync(join(lock, 'pid'), '2147483646\n')
    expect(run('folder-add', 'D:/Work/atlas').code).toBe(0)
    expect(existsSync(lock)).toBe(false)
    expect(existsSync(join(root, 'etc', 'talos-wsl', 'folders.lock'))).toBe(false)
  })

  it('takes over a lock with no pid once it is a few seconds old, but not a fresh one', () => {
    const lock = join(root, 'run', 'talos-wsl', 'folders.lock')
    mkdirSync(lock, { recursive: true })
    const fresh = run('folder-add', 'D:/Work/atlas')
    expect({ code: fresh.code, err: fresh.err.includes('in progress') }).toEqual({ code: 1, err: true })
    // killed between the mkdir and the pid write, a minute ago
    const old = new Date(Date.now() - 60_000)
    utimesSync(lock, old, old)
    expect(run('folder-add', 'D:/Work/atlas').code).toBe(0)
    expect(existsSync(lock)).toBe(false)
  })

  it('does not remove a lock someone else holds when it finishes', () => {
    const mount = join(bin, 'steal-lock-mount')
    writeFileSync(
      mount,
      [
        '#!/bin/sh',
        // while this add runs, its lock is taken over by another holder (a live pid that is not the script's)
        'echo 4242 > "$FAKE_ROOT/run/talos-wsl/folders.lock/pid"',
        'exec "$FAKE_ROOT/.bin/fake-mount" "$@"',
      ].join('\n'),
      { mode: 0o755 },
    )
    expect(runWith({ TALOS_WSL_MOUNT: mount }, 'folder-add', 'D:/Work/atlas').code).toBe(0)
    expect(readFileSync(join(root, 'run', 'talos-wsl', 'folders.lock', 'pid'), 'utf8').trim()).toBe('4242')
  })

  it('protect-add takes the same lock, since it rewrites fstab', () => {
    const lock = join(root, 'run', 'talos-wsl', 'folders.lock')
    mkdirSync(lock, { recursive: true })
    writeFileSync(join(lock, 'pid'), `${process.pid}\n`)
    const refused = run('protect-add', 'C:\\Users\\alex\\Projects\\talos-app')
    expect({ code: refused.code, err: refused.err.includes('in progress') }).toEqual({ code: 1, err: true })
  })

  it('gives overlapping adds of same-named folders distinct mount points', () => {
    const mount = join(bin, 'overlapping-mount')
    // the inner add runs while the first is in its mount helper; group-run.pl bounds it (no GNU timeout: a Mac has none)
    writeFileSync(
      mount,
      [
        '#!/bin/sh',
        'TALOS_WSL_MOUNT="$FAKE_ROOT/.bin/fake-mount" perl "$GROUP_RUN" 10 bash "$WSL_SCRIPT" folder-add "E:/Work/atlas" > "$FAKE_ROOT/inner-result" 2> "$FAKE_ROOT/inner-err"',
        'echo "$?" > "$FAKE_ROOT/inner-status"',
        'exec "$FAKE_ROOT/.bin/fake-mount" "$@"',
      ].join('\n'),
      { mode: 0o755 },
    )
    const first = runWith(
      { TALOS_WSL_MOUNT: mount, WSL_SCRIPT: SCRIPT, GROUP_RUN: join(ROOT, 'scripts', 'gate', 'group-run.pl') },
      'folder-add',
      'D:/Work/atlas',
    )
    expect(first.code).toBe(0)
    // the overlapping add was refused for the lock, not for some other reason
    expect(readFileSync(join(root, 'inner-status'), 'utf8').trim()).toBe('1')
    expect(readFileSync(join(root, 'inner-err'), 'utf8')).toContain('in progress')
    expect(run('folder-add', 'E:/Work/atlas').code).toBe(0)
    const targets = run('folder-list')
      .out.trim()
      .split('\n')
      .map((line) => line.split('\t')[0])
    expect(new Set(targets).size).toBe(2)
  })

  it('adding a folder with a separate drvfs mount returns a manageable Talos share', () => {
    const path = 'D:\\Work\\atlas'
    const external = 'D:/Work/atlas /mnt/archive drvfs rw,metadata 0 0\n'
    writeFileSync(join(root, 'etc', 'fstab'), external)
    const added = run('folder-add', path)
    expect(added.code).toBe(0)
    expect({
      returned: lastLine(added.out),
      listed: run('folder-list').out.trim(),
      preserved: etc('fstab').includes(external),
    }).toEqual({
      returned: '/mnt/win/atlas',
      listed: '/mnt/win/atlas\t' + path,
      preserved: true,
    })
  })

  it('keeps the last unterminated fstab record intact through a failed write and retry', () => {
    writeFileSync(join(root, 'etc', 'fstab'), '# local mounts')
    writeFileSync(join(bin, 'mv'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    const path = 'D:\\Work\\atlas'
    expect(runWith({ PATH: bin + ':' + baseEnv().PATH }, 'folder-add', path).code).not.toBe(0)
    expect(etc('fstab')).toBe('# local mounts')
    expect(calls()).toContain('umount ' + join(root, 'mnt', 'win', 'atlas'))
    expect(run('folder-add', path).code).toBe(0)
    expect(etc('fstab')).toContain('# local mounts\nD:/Work/atlas ')
    expect(run('folder-list').out.trim()).toBe('/mnt/win/atlas\t' + path)
  })

  it('adding a share after an unterminated fstab comment survives a reload', () => {
    writeFileSync(join(root, 'etc', 'fstab'), '# local mounts')
    expect(run('folder-add', 'D:\\Work\\atlas').code).toBe(0)
    expect(etc('fstab')).toContain('# local mounts\nD:/Work/atlas ')
    expect(run('folder-list').out.trim()).toBe('/mnt/win/atlas\tD:\\Work\\atlas')
  })

  it('the new share goes on its own line whatever the fstab ended in, and no existing line is rewritten', () => {
    const body = 'LABEL=root / ext4 defaults 0 1\n# kept as written  \t\n/dev/sdb1 /data ext4 noauto 0 2'
    const cases: [string, string][] = [
      ['a record with no final newline', body],
      ['a comment with no final newline', `${body}\n# local mounts`],
      ['a final newline', `${body}\n`],
      ['a blank last line', `${body}\n\n`],
      ['an empty file', ''],
    ]
    for (const [name, before] of cases) {
      writeFileSync(join(root, 'etc', 'fstab'), before)
      rmSync(join(root, '.calls'), { force: true })
      expect(run('folder-add', 'D:\\Work\\atlas').code, name).toBe(0)
      const after = etc('fstab')
      // everything that was there is still there, byte for byte, and the share is the one new line after it
      expect(after.startsWith(before), name).toBe(true)
      const added = after.slice(before.length)
      const line = before === '' || before.endsWith('\n') ? added : added.slice(1)
      expect(before === '' || before.endsWith('\n') ? true : added.startsWith('\n'), name).toBe(true)
      expect(line, name).toMatch(/^D:\/Work\/atlas \/mnt\/win\/atlas drvfs .* 0 0\n$/)
      expect(line.split('\n'), name).toHaveLength(2)
      expect(run('folder-list').out.trim(), name).toBe('/mnt/win/atlas\tD:\\Work\\atlas')
      rmSync(join(root, 'mnt'), { recursive: true, force: true })
    }
  })

  it('a share preserves a trailing apostrophe in its source', () => {
    const path = "C:\\Work\\Projects'"
    expect(run('folder-add', path).code).toBe(0)
    expect(calls()[0]).toContain(`${path} `)
    expect(run('folder-list').out.trim()).toBe(`/mnt/win/projects\t${path}`)
  })

  it('what the mount is asked for and what folder-list gives back is the folder, for every shell-special character a Windows folder name can hold', () => {
    const names = [
      "Projects'",
      "it's here'",
      "'quoted'",
      'cost$',
      '$HOME',
      '${PATH}',
      '$(whoami)',
      '`tick`',
      'a;b',
      'a&b',
      '[brackets] {braces}',
      '(paren)',
      '100%',
      'hash#tag',
      '~tilde',
      '!bang',
      'two  spaces',
      'trailing space inside',
      'caf\u00e9',
    ]
    for (const [i, n] of names.entries()) {
      const path = `C:\\Work ${i}\\${n}`
      const added = run('folder-add', path)
      expect(added.code, n).toBe(0)
      expect(calls().at(-1), n).toContain(` ${path} ${root}`)
      expect(run('folder-list').out.split('\n'), n).toContain(`${lastLine(added.out)}\t${path}`)
      // sharing it again finds the same line, so the source in fstab compares equal to what was asked for
      expect(lastLine(run('folder-add', path).out), n).toBe(lastLine(added.out))
    }
    expect(fstabLines()).toHaveLength(names.length)
  })

  it('a folder name that holds a literal \\040 or $ is not decoded or expanded, and fstab spaces are written as \\040', () => {
    const path = 'C:\\My Work\\a$b 040'
    expect(run('folder-add', path).code).toBe(0)
    expect(fstabLines()[0]?.split(' ')[0]).toBe('C:/My\\040Work/a$b\\040040')
    expect(run('folder-list').out.trim()).toBe(`/mnt/win/a-b-040\t${path}`)
  })

  it('preserves a final apostrophe through a failed mount, retry and reload', () => {
    const path = "C:\\Work\\Projects'"
    expect(runWith({ MOUNT_FAILS: '1' }, 'folder-add', path).code).not.toBe(0)
    expect(calls()[0]).toContain(path + ' ')
    expect(fstabLines()).toEqual([])
    expect(run('folder-add', path).code).toBe(0)
    expect(calls()[1]).toContain(path + ' ')
    expect(run('folder-list').out.trim()).toBe('/mnt/win/projects\t' + path)
  })

  const opts = 'rw,metadata,nofail,uid=1000,gid=1000,umask=022,fmask=011'

  it('is mounted first, then one drvfs line in fstab, owned by talos, at /mnt/win/<name>, with spaces escaped', () => {
    const r = run('folder-add', 'C:\\Users\\alex\\My Projects\\Atlas App')
    expect(r.code).toBe(0)
    expect(lastLine(r.out)).toBe('/mnt/win/atlas-app')
    expect(calls()).toEqual([
      `mount -t drvfs -o ${opts} C:\\Users\\alex\\My Projects\\Atlas App ${root}/mnt/win/atlas-app`,
    ])
    // nofail: a folder deleted on the Windows side must not stop the distro's start or its systemd user session
    expect(fstabLines()).toEqual([`C:/Users/alex/My\\040Projects/Atlas\\040App /mnt/win/atlas-app drvfs ${opts} 0 0`])
  })

  it('a folder that does not mount is not recorded, and its mount point goes (R1-8)', () => {
    const r = runWith({ MOUNT_FAILS: '1' }, 'folder-add', 'C:\\Users\\alex\\Projects\\gone')
    expect(r.code).not.toBe(0)
    expect(fstabLines()).toEqual([])
    expect(existsSync(join(root, 'mnt', 'win', 'gone'))).toBe(false)
  })

  it('adds a listable share when the external fstab entry has no final newline', () => {
    const path = 'D:\\Work\\atlas'
    const external = 'D:/Work/atlas /mnt/archive drvfs rw,metadata 0 0'
    writeFileSync(join(root, 'etc', 'fstab'), external)
    const added = run('folder-add', path)
    expect(added.code, added.err).toBe(0)
    expect(lastLine(added.out)).toBe('/mnt/win/atlas')
    expect(run('folder-list').out.trim()).toBe(`/mnt/win/atlas\t${path}`)
    expect(etc('fstab').split('\n')[0]).toBe(external)
  })

  it('rolls back the mount if it cannot check the end of the copied fstab', () => {
    const external = 'D:/Work/atlas /mnt/archive drvfs rw,metadata 0 0'
    writeFileSync(join(root, 'etc', 'fstab'), external)
    writeFileSync(join(bin, 'tail'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    const added = runWith({ PATH: `${bin}:${baseEnv().PATH}` }, 'folder-add', 'D:\\Work\\atlas')
    expect(added.code).toBe(1)
    expect(added.err).toContain('could not record the share in fstab')
    expect(etc('fstab')).toBe(external)
    expect(existsSync(join(root, 'mnt', 'win', 'atlas'))).toBe(false)
    expect(calls().map((call) => call.split(' ')[0])).toEqual(['mount', 'umount'])
  })

  it('reports when a failed fstab update also leaves the new mount in place', () => {
    const external = 'D:/Work/atlas /mnt/archive drvfs rw,metadata 0 0'
    writeFileSync(join(root, 'etc', 'fstab'), external)
    writeFileSync(join(bin, 'tail'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    const added = runWith({ PATH: `${bin}:${baseEnv().PATH}`, UMOUNT_FAILS: '1' }, 'folder-add', 'D:\\Work\\atlas')
    expect(added.code).toBe(1)
    expect(added.err).toContain('may still be mounted')
    expect(etc('fstab')).toBe(external)
    expect(existsSync(join(root, 'mnt', 'win', 'atlas'))).toBe(true)
    expect(calls().map((call) => call.split(' ')[0])).toEqual(['mount', 'umount'])
  })

  it('reports a mount failure even if the same folder has a separate drvfs mount', () => {
    const external = 'D:/Work/atlas /mnt/archive drvfs rw,metadata 0 0\n'
    writeFileSync(join(root, 'etc', 'fstab'), external)
    const added = runWith({ MOUNT_FAILS: '1' }, 'folder-add', 'D:\\Work\\atlas')
    expect(added.err).toContain('could not mount')
    expect(added.code).toBe(1)
    expect(etc('fstab')).toBe(external)
    expect(existsSync(join(root, 'mnt', 'win', 'atlas'))).toBe(false)
    expect(calls()).toHaveLength(1)
  })

  it('adds and removes a managed share without remounting a separate drvfs mount of the same folder', () => {
    const path = 'D:\\Work\\atlas'
    const external = 'D:/Work/atlas /mnt/archive drvfs rw,metadata 0 0\n'
    writeFileSync(join(root, 'etc', 'fstab'), external)
    const added = run('folder-add', '--read-only', path)
    expect(added.code).toBe(0)
    expect(lastLine(added.out)).toBe('/mnt/win/atlas')
    expect(run('folder-list').out.trim()).toBe(`/mnt/win/atlas\t${path}`)
    expect(lastLine(run('folder-add', '--read-only', path).out)).toBe('/mnt/win/atlas')
    expect(calls()).toHaveLength(1)
    expect(run('folder-remove', '/mnt/win/atlas').code).toBe(0)
    expect(etc('fstab')).toBe(external)
    expect(calls().every((call) => call.endsWith('/mnt/win/atlas'))).toBe(true)
  })

  it('--read-only mounts it ro (an agent cannot plant files there, git hooks included: R1-12)', () => {
    const r = run('folder-add', '--read-only', 'C:\\Users\\alex\\Projects\\atlas')
    expect(r.code).toBe(0)
    expect(r.out).toContain('read-only')
    expect(fstabLines()[0]).toContain(' drvfs ro,metadata,nofail,')
  })

  it('a stray trailing quote from a Windows argument is not part of the name (R1-8)', () => {
    expect(lastLine(run('folder-add', 'C:\\Users\\alex\\Projects\\atlas\\"').out)).toBe('/mnt/win/atlas')
    expect(fstabLines()[0]?.startsWith('C:/Users/alex/Projects/atlas ')).toBe(true)
  })

  it('the same folder twice is one line; another folder with the same name gets its own', () => {
    run('folder-add', 'C:\\Users\\alex\\Projects\\atlas')
    expect(lastLine(run('folder-add', 'c:\\users\\alex\\projects\\atlas\\').out)).toBe('/mnt/win/atlas')
    expect(fstabLines()).toHaveLength(1) // Windows paths fold case, and a trailing backslash is the same folder
    expect(lastLine(run('folder-add', 'D:\\Work\\atlas').out)).toBe('/mnt/win/atlas-2')
    expect(fstabLines()).toHaveLength(2)
  })

  it('two long folder names get usable distinct mount points', () => {
    const name = 'a'.repeat(254)
    expect(run('folder-add', `D:\\${name}`).code).toBe(0)
    const second = run('folder-add', `E:\\${name}`)
    expect(second.code, second.err).toBe(0)
    expect(fstabLines()).toHaveLength(2)
  })

  it('a long name keeps room for its number: every mount point is 255 bytes or less, distinct and the same on a second look', () => {
    // 300 characters is over the limit on its own; a colliding name is cut to leave room for -2, -3 ... -10
    const name = 'b'.repeat(300)
    const drives = 'DEFGHIJKLM'.split('')
    const at = drives.map((d) => lastLine(run('folder-add', `${d}:\\${name}`).out) as string)
    const comps = at.map((a) => a.slice('/mnt/win/'.length))
    expect(new Set(at).size).toBe(drives.length)
    for (const c of comps) expect(Buffer.byteLength(c)).toBeLessThanOrEqual(255)
    expect(comps[1]).toBe(`${'b'.repeat(253)}-2`)
    expect(comps[9]).toBe(`${'b'.repeat(252)}-10`)
    // asking again for a folder already shared gives its own mount point back, not a new one
    expect(lastLine(run('folder-add', `E:\\${name}`).out)).toBe(at[1])
    expect(fstabLines()).toHaveLength(drives.length)
    expect(
      run('folder-list')
        .out.trim()
        .split('\n')
        .map((l) => l.split('\t')[0]),
    ).toEqual(at)
  })

  it('retrying a recorded but unmounted share mounts it again', () => {
    const path = 'D:\\Work\\atlas'
    expect(run('folder-add', path).code).toBe(0)
    mkdirSync(join(root, 'proc'))
    writeFileSync(join(root, 'proc', 'mounts'), '/dev/root / ext4 rw 0 0\n')
    rmSync(join(root, '.calls'))
    expect(run('folder-add', path).code).toBe(0)
    expect(calls()).toHaveLength(1)
    expect(calls()[0]).toContain('-t drvfs -o rw,metadata,nofail,uid=1000,gid=1000,umask=022,fmask=011')
    // a mount that fails is not reported as shared
    rmSync(join(root, '.calls'))
    const failed = runWith({ MOUNT_FAILS: '1' }, 'folder-add', path)
    expect(failed.code).not.toBe(0)
    expect(failed.err).toContain('could not mount')
    expect(fstabLines()).toHaveLength(1)
  })

  it('a recorded share that is already mounted makes no mount call when asked for again', () => {
    const path = 'D:\\Work\\atlas'
    const added = run('folder-add', path)
    const at = lastLine(added.out) as string
    mkdirSync(join(root, 'proc'))
    writeFileSync(join(root, 'proc', 'mounts'), `/dev/root / ext4 rw 0 0\nD:\\134Work\\134atlas ${at} drvfs rw 0 0\n`)
    rmSync(join(root, '.calls'))
    const again = run('folder-add', path)
    expect({ code: again.code, out: again.out.includes('already shared') }).toEqual({ code: 0, out: true })
    expect(calls()).toHaveLength(0)
  })

  it('a folder with spaces shared twice is still one line(found live on Titan: the escaped spaces did not compare)', () => {
    run('folder-add', 'C:\\Users\\Public\\Documents\\Talos E2E Test')
    const again = run('folder-add', 'C:\\Users\\Public\\Documents\\Talos E2E Test')
    expect(again.out).toContain('already shared')
    expect(lastLine(again.out)).toBe('/mnt/win/talos-e2e-test')
    expect(fstabLines()).toHaveLength(1)
  })

  it('refuses drives, system folders, profiles, secrets anywhere, and other spellings of them (R1-4)', () => {
    for (const bad of [
      'C:\\',
      'C:',
      'C:\\Windows',
      'c:\\WINDOWS\\System32',
      'C:\\Windows.old\\x',
      'C:\\Program Files\\App',
      'C:\\Program Files (x86)',
      'C:\\ProgramData\\x',
      'C:\\Documents and Settings\\alex',
      'C:\\Users',
      'C:\\Users\\alex',
      'C:\\Users\\All Users\\x',
      'C:\\Users\\alex\\AppData\\Roaming',
      'C:\\Users\\alex\\Application Data',
      'D:\\backup\\AppData\\Local',
      'C:\\Users\\alex\\.ssh',
      'C:\\Users\\alex\\Projects\\.aws',
      'D:\\keys\\.gnupg',
      'C:\\PROGRA~1\\App',
      'C:\\Users\\alex\\MYPROJ~1',
      'C:\\Users\\alex\\\\Projects',
      'C:\\Users\\alex\\Projects.',
      'C:\\Users\\alex\\Projects \\x',
      'relative\\path',
      '\\\\server\\share\\x',
      '\\\\?\\C:\\Users\\alex\\x',
      'C:\\Users\\alex\\..\\bob\\x',
    ]) {
      const r = run('folder-add', bad)
      expect(r.code, bad).not.toBe(0)
      expect(r.err, bad).not.toBe('')
    }
    expect(fstabLines()).toEqual([])
    expect(calls()).toEqual([])
  })

  it('shares a long folder name containing a literal tilde and digits', () => {
    const path = 'D:\\Work\\Forecast~2026 final reports'
    const added = run('folder-add', path)
    expect(added.code, added.err).toBe(0)
    expect(run('folder-list').out.trim()).toBe(`/mnt/win/forecast-2026-final-reports\t${path}`)
  })

  it('reports a failed mount for a long folder name with a tilde and leaves no share behind', () => {
    const path = 'D:\\Work\\Forecast~2026 final reports'
    const added = runWith({ MOUNT_FAILS: '1' }, 'folder-add', path)
    expect(added.err).toContain('could not mount')
    expect(added.code).toBe(1)
    expect(fstabLines()).toEqual([])
    expect(existsSync(join(root, 'mnt', 'win', 'forecast-2026-final-reports'))).toBe(false)
  })

  it("refuses Talos's own files on the Windows side: a share that is one, holds one or sits inside one (R1-1)", () => {
    expect(run('protect-add', 'C:\\Users\\alex\\Projects\\talos-app').code).toBe(0)
    run('protect-add', 'C:\\Users\\alex\\Projects\\talos-app')
    expect(
      readFileSync(join(root, 'etc', 'talos-wsl', 'protected'), 'utf8')
        .trim()
        .split('\n'),
    ).toHaveLength(1)
    for (const bad of [
      'C:\\Users\\alex\\Projects\\talos-app',
      'c:\\users\\alex\\projects\\TALOS-APP\\apps\\windows',
      'C:\\Users\\alex\\Projects',
    ]) {
      const r = run('folder-add', bad)
      expect(r.code, bad).not.toBe(0)
    }
    expect(calls()).toEqual([])
    // a sibling is fine, and so is a folder whose name only starts the same
    expect(run('folder-add', 'C:\\Users\\alex\\Projects\\atlas').code).toBe(0)
    expect(run('folder-add', 'C:\\Users\\alex\\Projects\\talos-app-notes').code).toBe(0)
  })

  it('protecting a folder already shared takes the share out: an install over an older one leaves none (R2-5)', () => {
    run('folder-add', 'C:\\Users\\alex\\Projects\\talos-app\\docs')
    run('folder-add', 'C:\\Users\\alex\\Projects\\atlas')
    const r = run('protect-add', 'c:\\users\\alex\\projects\\TALOS-APP')
    expect(r.code).toBe(0)
    expect(r.out).toContain('it was shared at /mnt/win/docs; no longer')
    expect(calls()).toContain(`umount ${root}/mnt/win/docs`)
    expect(fstabLines().map((l) => l.split(' ')[1])).toEqual(['/mnt/win/atlas'])
  })

  describe('shared again in the other mode (R2-3)', () => {
    const W = 'C:\\Users\\alex\\Projects\\atlas'
    const ro = opts.replace(/^rw,/, 'ro,')
    it('read-write, then --read-only: mounted again read-only, and fstab says so', () => {
      run('folder-add', W)
      rmSync(join(root, '.calls'))
      const r = run('folder-add', '--read-only', W)
      expect(r.code).toBe(0)
      expect(r.out).toContain('(read-only), was read-write')
      expect(lastLine(r.out)).toBe('/mnt/win/atlas')
      // not lazy: a folder in use is refused, not left writable behind a read-only mount point
      expect(calls()).toEqual([`umount ${root}/mnt/win/atlas`, `mount -t drvfs -o ${ro} ${W} ${root}/mnt/win/atlas`])
      expect(fstabLines()).toEqual([`C:/Users/alex/Projects/atlas /mnt/win/atlas drvfs ${ro} 0 0`])
    })
    it('read-only, then read-write: mounted again read-write', () => {
      run('folder-add', '--read-only', W)
      const r = run('folder-add', W)
      expect(r.out).toContain('(read-write), was read-only')
      expect(fstabLines()).toEqual([`C:/Users/alex/Projects/atlas /mnt/win/atlas drvfs ${opts} 0 0`])
    })
    it('the same mode again changes nothing', () => {
      run('folder-add', '--read-only', W)
      rmSync(join(root, '.calls'))
      expect(run('folder-add', '--read-only', W).out).toContain('already shared (read-only)')
      expect(calls()).toEqual([])
    })
    it('a folder in use is refused loudly and stays as it was', () => {
      run('folder-add', W)
      const r = runWith({ UMOUNT_FAILS: '1' }, 'folder-add', '--read-only', W)
      expect(r.code).toBe(1)
      expect(r.err).toContain('could not unmount')
      expect(r.err).toContain('so it stays read-write')
      expect(fstabLines()).toEqual([`C:/Users/alex/Projects/atlas /mnt/win/atlas drvfs ${opts} 0 0`])
    })
    it('a new mode that does not mount puts the old one back and says so', () => {
      run('folder-add', W)
      rmSync(join(root, '.calls'))
      const r = runWith({ MOUNT_FAIL_RO: '1' }, 'folder-add', '--read-only', W)
      expect(r.code).toBe(1)
      expect(r.err).toContain('it is mounted read-write again, as before')
      expect(calls().at(-1)).toBe(`mount -t drvfs -o ${opts} ${W} ${root}/mnt/win/atlas`)
      expect(fstabLines()[0]).toContain(` drvfs ${opts} `)
    })
    it('when the old mode does not mount again either, it says it is not mounted now, not that it stays (R3-6)', () => {
      run('folder-add', W)
      const r = runWith({ MOUNT_FAILS: '1' }, 'folder-add', '--read-only', W)
      expect(r.code).toBe(1)
      expect(r.err).toContain('it is not mounted now; fstab still shares it read-write')
      expect(r.err).not.toContain('again, as before')
      expect(fstabLines()[0]).toContain(` drvfs ${opts} `)
    })
  })

  describe('a mode change that would overlap a share in the other mode (R4-3)', () => {
    it('a read-only parent made read-write, over a read-only child, is refused', () => {
      run('folder-add', '--read-only', 'C:\\Users\\alex\\Projects\\atlas\\docs')
      run('folder-add', '--read-only', 'C:\\Users\\alex\\Projects\\atlas')
      const r = run('folder-add', 'C:\\Users\\alex\\Projects\\atlas')
      expect(r.code).toBe(1)
      expect(r.err).toContain('is shared read-only at /mnt/win/docs')
      expect(fstabLines().every((l) => l.includes(' drvfs ro,'))).toBe(true)
    })
    it('a read-write child made read-only, inside a read-write parent, is refused', () => {
      run('folder-add', 'C:\\Users\\alex\\Projects\\atlas')
      run('folder-add', 'C:\\Users\\alex\\Projects\\atlas\\docs')
      const r = run('folder-add', '--read-only', 'C:\\Users\\alex\\Projects\\atlas\\docs')
      expect(r.code).toBe(1)
      expect(r.err).toContain('is shared read-write at /mnt/win/atlas')
      expect(fstabLines().every((l) => l.includes(' drvfs rw,'))).toBe(true)
    })
    it('a share alone changes mode as before (it is not in its own way)', () => {
      run('folder-add', 'C:\\Users\\alex\\Projects\\atlas')
      expect(run('folder-add', '--read-only', 'C:\\Users\\alex\\Projects\\atlas').code).toBe(0)
    })
  })

  describe('a share of a parent or child in the other mode (R3-4)', () => {
    it('a read-write share holding a read-only one is refused, naming it', () => {
      run('folder-add', '--read-only', 'C:\\Users\\alex\\Projects\\atlas\\docs')
      const r = run('folder-add', 'C:\\Users\\alex\\Projects\\atlas')
      expect(r.code).toBe(1)
      expect(r.err).toContain('C:\\Users\\alex\\Projects\\atlas\\docs is shared read-only at /mnt/win/docs')
      expect(fstabLines()).toHaveLength(1)
    })
    it('a read-write share inside a read-only one is refused too', () => {
      run('folder-add', '--read-only', 'C:\\Users\\alex\\Projects\\atlas')
      expect(run('folder-add', 'C:\\Users\\alex\\Projects\\atlas\\docs').code).toBe(1)
    })
    it('a read-only share inside a read-write one is refused: it would be writable through the parent', () => {
      run('folder-add', 'C:\\Users\\alex\\Projects\\atlas')
      const r = run('folder-add', '--read-only', 'C:\\Users\\alex\\Projects\\atlas\\docs')
      expect(r.code).toBe(1)
      expect(r.err).toContain('is shared read-write at /mnt/win/atlas')
    })
    it('the same mode overlapping is fine, and so is a sibling in the other mode', () => {
      run('folder-add', 'C:\\Users\\alex\\Projects\\atlas')
      expect(run('folder-add', 'C:\\Users\\alex\\Projects\\atlas\\docs').code).toBe(0)
      expect(run('folder-add', '--read-only', 'C:\\Users\\alex\\Projects\\atlas-notes').code).toBe(0)
    })
  })

  describe('a share that cannot be unmounted (R3-1)', () => {
    it('folder-remove refuses, says so, and keeps its fstab line: never "no longer shared" while it is live', () => {
      run('folder-add', 'C:\\Users\\alex\\Projects\\atlas')
      const r = runWith({ UMOUNT_FAILS: '1' }, 'folder-remove', '/mnt/win/atlas')
      expect(r.code).toBe(1)
      expect(r.err).toContain('is in use in the distro')
      expect(r.out).not.toContain('no longer shared')
      expect(fstabLines()).toHaveLength(1)
    })
    it('one that is not mounted at all (its folder deleted on Windows) is removed', () => {
      run('folder-add', 'C:\\Users\\alex\\Projects\\atlas')
      mkdirSync(join(root, 'proc'), { recursive: true })
      writeFileSync(join(root, 'proc', 'mounts'), '/dev/sdc / ext4 rw 0 0\n')
      const r = runWith({ UMOUNT_FAILS: '1' }, 'folder-remove', '/mnt/win/atlas')
      expect(r.code).toBe(0)
      expect(fstabLines()).toEqual([])
    })
    it('protect-add over a share in use takes its line out, says it stays mounted until a restart, and exits 3', () => {
      run('folder-add', 'C:\\Users\\alex\\Projects\\talos-app\\docs')
      const r = runWith({ UMOUNT_FAILS: '1' }, 'protect-add', 'C:\\Users\\alex\\Projects\\talos-app')
      expect(r.code).toBe(3)
      expect(r.out).toContain('stays mounted until the distro restarts')
      expect(r.out).not.toContain('; no longer')
      expect(fstabLines()).toEqual([])
    })
    it('isolation refuses while a share of a protected folder is still mounted', () => {
      run('protect-add', 'C:\\Users\\alex\\Projects\\talos-app')
      mkdirSync(join(root, 'proc', 'sys', 'fs', 'binfmt_misc'), { recursive: true })
      mkdirSync(join(root, 'mnt', 'wsl'), { recursive: true })
      writeFileSync(
        join(root, 'proc', 'mounts'),
        '/dev/sdc / ext4 rw 0 0\ntalos-private /mnt/wsl tmpfs rw 0 0\n' +
          'C:\\134Users\\134alex\\134Projects\\134talos-app\\134docs /mnt/win/docs 9p rw,aname=drvfs 0 0\n',
      )
      const r = run('isolation')
      expect(r.code).toBe(1)
      expect(r.err).toContain("a share of Talos's own files is still mounted: /mnt/win/docs")
    })
  })

  it('leaves every other fstab line alone, and remove unmounts and takes out only its own', () => {
    writeFileSync(join(root, 'etc', 'fstab'), 'LABEL=cloudimg-rootfs / ext4 defaults 0 1\n')
    run('folder-add', 'C:\\Users\\alex\\Projects\\atlas')
    run('folder-add', 'C:\\Users\\alex\\Projects\\notes')
    expect(run('folder-remove', '/mnt/win/atlas').code).toBe(0)
    expect(calls().some((l) => l.startsWith('umount') && l.endsWith(`${root}/mnt/win/atlas`))).toBe(true)
    expect(etc('fstab')).toContain('LABEL=cloudimg-rootfs / ext4 defaults 0 1')
    expect(fstabLines().map((l) => l.split(' ')[1])).toEqual(['/mnt/win/notes'])
    expect(run('folder-remove', '/mnt/win/nothing-here').code).not.toBe(0)
  })

  it('folder-list prints each mounted Windows folder and where it is', () => {
    run('folder-add', 'C:\\Users\\alex\\Projects\\atlas')
    expect(run('folder-list').out.trim()).toBe('/mnt/win/atlas\tC:\\Users\\alex\\Projects\\atlas')
  })
})

describe('the status the tray reads every 30 s (Windows step 2; Fable R1-1, R1-2 on edb035b3)', () => {
  // stand-ins on PATH: runuser (the tray asks systemd, as talos, about the supervisor: $FAKE_STATE, after $FAKE_DELAY s;
  // and reads Main's state file as talos: $FAKE_MAIN), id (talos is uid 1000 here), and systemctl and loginctl that write
  // down what they were asked (the agent stopped when the distro is not cut off from Windows)
  const withState = (state: string, exit = 0, main?: string, delay = 0) => {
    writeFileSync(
      join(bin, 'runuser'),
      `#!/bin/sh\n[ "$FAKE_DELAY" = 0 ] || sleep "$FAKE_DELAY"\ncase "$*" in *head*) [ -n "$FAKE_MAIN" ] && echo "$FAKE_MAIN"; exit 0 ;; esac\necho "$FAKE_STATE"\nexit ${exit}\n`,
      { mode: 0o755 },
    )
    writeFileSync(
      join(bin, 'id'),
      '#!/bin/sh\n[ "$1 $2" = "-u talos" ] && { echo 1000; exit 0; }\nexec /usr/bin/id "$@"\n',
      {
        mode: 0o755,
      },
    )
    for (const c of ['systemctl', 'loginctl'])
      writeFileSync(join(bin, `fake-${c}`), `#!/bin/sh\necho "${c} $*" >> "$TALOS_WSL_ROOT/.stops"\n`, { mode: 0o755 })
    return {
      PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      FAKE_STATE: state,
      FAKE_MAIN: main ?? '',
      FAKE_DELAY: String(delay),
      TALOS_WSL_SYSTEMCTL: join(bin, 'fake-systemctl'),
      TALOS_WSL_LOGINCTL: join(bin, 'fake-loginctl'),
    }
  }
  const stops = () =>
    existsSync(join(root, '.stops')) ? readFileSync(join(root, '.stops'), 'utf8').trim().split('\n') : []
  const proc = (o: { interop?: boolean } = {}) => {
    mkdirSync(join(root, 'proc', 'sys', 'fs', 'binfmt_misc'), { recursive: true })
    writeFileSync(join(root, 'etc', 'wsl.conf'), o.interop ? '[boot]\nsystemd=true\n' : '[interop]\nenabled=false\n')
    writeFileSync(join(root, 'proc', 'mounts'), '/dev/sdc / ext4 rw 0 0\ntalos-private /mnt/wsl tmpfs rw 0 0\n')
    mkdirSync(join(root, 'mnt', 'wsl'), { recursive: true })
  }

  it.skipIf(linuxOnly)('isolation first, on a line of its own, then the supervisor and Main (Linux)', () => {
    proc()
    const r = runWith(withState('active'), 'status')
    expect(r.code).toBe(0)
    expect(r.out).toBe('isolated=yes\nsupervisor=active main=unknown launch=unknown\n')
    expect(stops()).toEqual([])
  })

  // skip: the stand-in runuser and the /proc layout the status reads are Linux-only
  it.skipIf(linuxOnly)(
    "the supervisor's first-start waiting reasons reach the tray; other words stay unknown (#835, Linux)",
    () => {
      proc()
      const last = (main: string) =>
        runWith(withState('active', 0, main), 'status')
          .out.trim()
          .split('\n')
          .pop()
      for (const reason of ['theme', 'security_notes'])
        expect(last(`main=waiting:${reason}`)).toBe(`supervisor=active main=waiting:${reason} launch=unknown`)
      expect(last('main=waiting:made_up')).toBe('supervisor=active main=unknown launch=unknown')
    },
  )

  it.skipIf(linuxOnly)('a supervisor restarting or stopped, as systemd names it (Linux)', () => {
    proc()
    expect(runWith(withState('activating', 3), 'status').out).toBe(
      'isolated=yes\nsupervisor=activating main=unknown launch=unknown\n',
    )
    expect(runWith(withState('inactive', 3), 'status').out).toBe(
      'isolated=yes\nsupervisor=inactive main=unknown launch=unknown\n',
    )
    expect(runWith(withState('failed', 3), 'status').out).toBe(
      'isolated=yes\nsupervisor=failed main=unknown launch=unknown\n',
    )
  })

  it.skipIf(linuxOnly)(
    'not cut off from Windows: says so first, and stops the agent (its user manager and its logins), as root (Linux)',
    () => {
      proc({ interop: true })
      const r = runWith(withState('active'), 'status')
      expect(r.code).toBe(0)
      expect(r.out.split('\n')[0]).toBe('isolated=no')
      expect(stops()).toEqual([`systemctl stop --no-block user${'@'}1000.service`, 'loginctl terminate-user talos'])
    },
  )

  it.skipIf(linuxOnly)('hold stops the agent too before it ends, saying why (Linux)', () => {
    proc({ interop: true })
    const r = runWith(withState('active'), 'hold')
    expect(r.code).toBe(1)
    expect(r.err).toContain('refused: ')
    expect(stops()).toEqual([`systemctl stop --no-block user${'@'}1000.service`, 'loginctl terminate-user talos'])
  })

  it.skipIf(linuxOnly)(
    'a stalled user manager (the agent can SIGSTOP its own) is "unknown" within seconds, and isolation still comes first (Linux)',
    () => {
      proc({ interop: true })
      const t = Date.now()
      const r = runWith(withState('active', 0, 'main=running', 20), 'status')
      expect(Date.now() - t).toBeLessThan(8000)
      expect(r.out).toBe('isolated=no\nsupervisor=unknown main=unknown launch=unknown\n')
    },
    15000,
  )

  it.skipIf(linuxOnly)('an answer it cannot read is "unknown", never a word the tray would trust (Linux)', () => {
    proc()
    expect(runWith(withState('active; rm -rf /'), 'status').out).toBe(
      'isolated=yes\nsupervisor=unknown main=unknown launch=unknown\n',
    )
    expect(runWith(withState(''), 'status').out).toBe('isolated=yes\nsupervisor=unknown main=unknown launch=unknown\n')
  })

  it.skipIf(linuxOnly)(
    "Main's own state, read as talos, in the supervisor's words only (the tray's \"not signed in\") (Linux)",
    () => {
      proc()
      const line = (main: string) => runWith(withState('active', 0, main), 'status').out
      expect(line('main=signin')).toBe('isolated=yes\nsupervisor=active main=signin launch=unknown\n')
      expect(line('main=running')).toBe('isolated=yes\nsupervisor=active main=running launch=unknown\n')
      expect(line('main=no_bridge')).toBe('isolated=yes\nsupervisor=active main=no_bridge launch=unknown\n')
      expect(line('main=no-bridge')).toBe('isolated=yes\nsupervisor=active main=unknown launch=unknown\n')
      expect(line('main=waiting:trust')).toBe('isolated=yes\nsupervisor=active main=waiting:trust launch=unknown\n')
      expect(line('main=waiting:rm -rf')).toBe('isolated=yes\nsupervisor=active main=unknown launch=unknown\n')
      expect(line('running')).toBe('isolated=yes\nsupervisor=active main=unknown launch=unknown\n')
    },
  )

  it("each status gives WSL's interop entry back to the other distros, but only while cut off from Windows (R3-6)", () => {
    proc()
    const bf = join(root, 'proc', 'sys', 'fs', 'binfmt_misc')
    writeFileSync(join(bf, 'register'), '')
    expect(runWith(withState('active'), 'status').out.split('\n')[0]).toBe('isolated=yes')
    expect(readFileSync(join(bf, 'register'), 'utf8')).toBe(':WSLInterop:M::MZ::/init:P\n')
    proc({ interop: true })
    writeFileSync(join(bf, 'register'), '')
    expect(runWith(withState('active'), 'status').out.split('\n')[0]).toBe('isolated=no')
    expect(readFileSync(join(bf, 'register'), 'utf8')).toBe('')
  })

  it("systemd-binfmt never unregisters WSL's entries at this distro's shutdown, and its start gives the entry back", () => {
    const units = run('units').out.split('----\n')
    const dropin = units[units.length - 1]
    expect(dropin).toMatch(/^\[Service\]$/m)
    expect(dropin).toMatch(/^ExecStop=$/m)
    expect(dropin).toMatch(/^ExecStart=$/m)
    expect(dropin).toMatch(/^ExecStart=\/opt\/talos-wsl\/talos-wsl\.sh give-back-interop$/m)
    expect(readFileSync(SCRIPT, 'utf8')).toContain(
      'put_unit binfmt_dropin /etc/systemd/system/systemd-binfmt.service.d/talos.conf',
    )
  })

  it('in the test root, the stop commands default to `true`: a test never stops the real machine', () => {
    const sh = readFileSync(SCRIPT, 'utf8')
    expect(sh).toMatch(/SYSTEMCTL="\$\{TALOS_WSL_SYSTEMCTL:-\$\(\[ -n "\$R" \] && echo true \|\| echo systemctl\)\}"/)
    expect(sh).toMatch(/LOGINCTL="\$\{TALOS_WSL_LOGINCTL:-\$\(\[ -n "\$R" \] && echo true \|\| echo loginctl\)\}"/)
  })
})

// The update of the distro's checkout to the release Setup carries (setup-user.sh update_repo), run on its own against real git
// repositories: a plain fast-forward, a checkout with a commit of its own, uncommitted edits, and no checkout yet.
describe('setup-user.sh: the checkout becomes the release, keeping what it had of its own', () => {
  const sh = readFileSync(join(ROOT, 'apps', 'windows', 'distro', 'setup-user.sh'), 'utf8')
  const fn = sh.slice(sh.indexOf('# >>> update_repo'), sh.indexOf('# <<< update_repo'))
  const g = (cwd: string, ...a: string[]) =>
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, encoding: 'utf8' })
  /** a release repo with two commits, its bundle at the second, and a checkout of the first */
  function world() {
    const t = mkdtempSync(join(tmpdir(), 'upd-repo-'))
    made.push(t)
    const src = join(t, 'src')
    mkdirSync(src)
    g(src, 'init', '-q', '-b', 'main')
    writeFileSync(join(src, 'a.txt'), 'one\n')
    g(src, 'add', '-A')
    g(src, 'commit', '-qm', 'one')
    const repo = join(t, 'talos-app')
    g(t, 'clone', '-q', src, repo)
    writeFileSync(join(src, 'a.txt'), 'two\n')
    g(src, 'commit', '-qam', 'two')
    const bundle = join(t, 'talos-src.bundle')
    g(src, 'bundle', 'create', '-q', bundle, 'HEAD', 'main')
    const release = g(src, 'rev-parse', 'HEAD').stdout.trim()
    return { t, repo, bundle, release }
  }
  const made: string[] = []
  afterEach(() => {
    for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
  })
  /** the function alone, as setup-user.sh runs it (set -euo pipefail), with no git identity or global config of the runner's */
  const update = (repo: string, bundle: string, dry = '0') => {
    const home = mkdtempSync(join(tmpdir(), 'upd-home-'))
    made.push(home)
    return spawnSync(
      'bash',
      [
        '-c',
        `set -euo pipefail\nrun() { if [ "$DRY" = 1 ]; then echo "would run: $1"; else "$@"; fi; }\nDRY="$3" REPO="$1" BUNDLE="$2"\n${fn}\nupdate_repo`,
        'x',
        repo,
        bundle,
        dry,
      ],
      {
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '', HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      },
    )
  }
  const isRelease = (w: ReturnType<typeof world>) => {
    expect(g(w.repo, 'rev-parse', 'HEAD').stdout.trim()).toBe(w.release)
    expect(g(w.repo, 'status', '--porcelain').stdout).toBe('')
  }
  it('fast-forwards a checkout that is only behind, and says nothing', () => {
    const w = world()
    const r = update(w.repo, w.bundle)
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe('')
    expect(g(w.repo, 'rev-parse', 'HEAD').stdout.trim()).toBe(w.release)
  })
  it('a checkout with a commit of its own becomes the release, and that commit is kept on a talos-before branch', () => {
    const w = world()
    writeFileSync(join(w.repo, 'b.txt'), 'mine\n')
    g(w.repo, 'add', '-A')
    g(w.repo, 'commit', '-qm', 'a commit in the distro')
    const mine = g(w.repo, 'rev-parse', 'HEAD').stdout.trim()
    const r = update(w.repo, w.bundle)
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toMatch(/had changes of its own: they are kept \(branch talos-before-\d{8}-\d{6}/)
    expect(g(w.repo, 'rev-parse', 'HEAD').stdout.trim()).toBe(w.release)
    const kept = g(w.repo, 'branch', '--list', 'talos-before-*', '--format=%(objectname)').stdout.trim()
    expect(kept).toBe(mine)
  })
  it('uncommitted edits are kept in a stash, and the work tree is the release', () => {
    const w = world()
    writeFileSync(join(w.repo, 'a.txt'), 'edited, not committed\n')
    writeFileSync(join(w.repo, 'new.txt'), 'untracked\n')
    const r = update(w.repo, w.bundle)
    expect(r.status, r.stderr).toBe(0)
    expect(readFileSync(join(w.repo, 'a.txt'), 'utf8')).toBe('two\n')
    expect(g(w.repo, 'status', '--porcelain').stdout).toBe('')
    expect(g(w.repo, 'stash', 'list').stdout).toMatch(/talos-before-\d{8}-\d{6}/)
    // the stash really holds both edits
    expect(g(w.repo, 'stash', 'show', '--include-untracked', '--name-only', 'stash@{0}').stdout).toMatch(
      /a\.txt[\s\S]*new\.txt/,
    )
  })
  it('a merge left half-done with a conflict is given up, its commit kept, and the checkout is the release (Fable)', () => {
    const w = world()
    g(w.repo, 'checkout', '-qb', 'side')
    writeFileSync(join(w.repo, 'a.txt'), 'side\n')
    g(w.repo, 'commit', '-qam', 'side')
    g(w.repo, 'checkout', '-q', '-')
    writeFileSync(join(w.repo, 'a.txt'), 'main side\n')
    g(w.repo, 'commit', '-qam', 'main side')
    expect(g(w.repo, 'merge', 'side').status).not.toBe(0) // a conflict: the merge stays in progress
    const r = update(w.repo, w.bundle)
    expect(r.status, r.stderr).toBe(0)
    isRelease(w)
    expect(g(w.repo, 'branch', '--list', 'talos-before-*').stdout).toMatch(/talos-before-/)
  })
  it('a lock left by a git that died does not stop it (Fable)', () => {
    const w = world()
    writeFileSync(join(w.repo, '.git', 'index.lock'), '')
    const r = update(w.repo, w.bundle)
    expect(r.status, r.stderr).toBe(0)
    isRelease(w)
  })
  it('a checkout ahead of the release (commits on top of it) becomes the release, those commits kept (Fable)', () => {
    const w = world()
    g(w.repo, 'pull', '-q', w.bundle, 'main')
    writeFileSync(join(w.repo, 'c.txt'), 'on top\n')
    g(w.repo, 'add', '-A')
    g(w.repo, 'commit', '-qm', 'on top of the release')
    const mine = g(w.repo, 'rev-parse', 'HEAD').stdout.trim()
    const r = update(w.repo, w.bundle)
    expect(r.status, r.stderr).toBe(0)
    isRelease(w)
    expect(g(w.repo, 'branch', '--list', 'talos-before-*', '--format=%(objectname)').stdout.trim()).toBe(mine)
  })
  it('an edit to a file the release does not touch is kept, not built (a fast-forward alone would leave it) (Fable)', () => {
    const w = world()
    writeFileSync(join(w.repo, 'untouched.txt'), 'x\n')
    g(w.repo, 'add', '-A')
    g(w.repo, 'commit', '-qm', 'a file the release lacks')
    g(w.repo, 'reset', '-q', '--hard', 'HEAD~1')
    writeFileSync(join(w.repo, 'later.txt'), 'edited\n') // untracked, and the release never names it
    const r = update(w.repo, w.bundle)
    expect(r.status, r.stderr).toBe(0)
    isRelease(w)
    expect(existsSync(join(w.repo, 'later.txt'))).toBe(false)
    expect(g(w.repo, 'stash', 'list').stdout).toMatch(/talos-before-/)
  })
  it('a dry run changes nothing and says what it would do', () => {
    const w = world()
    const before = g(w.repo, 'rev-parse', 'HEAD').stdout.trim()
    const r = update(w.repo, w.bundle, '1')
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('would make')
    expect(g(w.repo, 'rev-parse', 'HEAD').stdout.trim()).toBe(before)
  })
  it('preserves a local ignored file when the incoming release starts tracking its path', () => {
    const w = world()
    const src = join(w.t, 'src')
    writeFileSync(join(src, 'notes.txt'), 'release copy\n')
    expect(g(src, 'add', 'notes.txt').status).toBe(0)
    expect(g(src, 'commit', '-qm', 'track notes').status).toBe(0)
    const next = join(w.t, 'next.bundle')
    expect(g(src, 'bundle', 'create', next, 'HEAD', 'main').status).toBe(0)
    writeFileSync(join(w.repo, '.git', 'info', 'exclude'), 'notes.txt\n')
    writeFileSync(join(w.repo, 'notes.txt'), 'local copy\n')
    const r = update(w.repo, next)
    expect(r.status, r.stderr).toBe(0)
    const local = readFileSync(join(w.repo, 'notes.txt'), 'utf8')
    const stashed = g(w.repo, 'show', 'stash@{0}^3:notes.txt').stdout
    expect([local, stashed], r.stdout + r.stderr).toContain('local copy\n')
  })
  /** a bundle whose release adds a file under a directory path, `cfg/x` */
  function nextAddingUnderCfg(w: ReturnType<typeof world>) {
    const src = join(w.t, 'src')
    mkdirSync(join(src, 'cfg'))
    writeFileSync(join(src, 'cfg', 'x'), 'release x\n')
    expect(g(src, 'add', 'cfg/x').status).toBe(0)
    expect(g(src, 'commit', '-qm', 'track cfg/x').status).toBe(0)
    const next = join(w.t, 'next.bundle')
    expect(g(src, 'bundle', 'create', next, 'HEAD', 'main').status).toBe(0)
    return next
  }
  it('keeps an ignored local file that sits where the release adds a directory', () => {
    const w = world()
    const next = nextAddingUnderCfg(w)
    writeFileSync(join(w.repo, '.git', 'info', 'exclude'), 'cfg\n')
    writeFileSync(join(w.repo, 'cfg'), 'local cfg file\n')
    const r = update(w.repo, next)
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toMatch(/had changes of its own/)
    expect(readFileSync(join(w.repo, 'cfg', 'x'), 'utf8')).toBe('release x\n')
    expect(g(w.repo, 'show', 'stash@{0}^3:cfg').stdout).toBe('local cfg file\n')
  })
  it('keeps an ignored local symlink that sits where the release adds a directory', () => {
    const w = world()
    const next = nextAddingUnderCfg(w)
    writeFileSync(join(w.repo, '.git', 'info', 'exclude'), 'cfg\n')
    symlinkSync(join(w.t, 'elsewhere'), join(w.repo, 'cfg'))
    const r = update(w.repo, next)
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toMatch(/had changes of its own/)
    expect(g(w.repo, 'show', 'stash@{0}^3:cfg').stdout).toBe(join(w.t, 'elsewhere'))
  })
  /** a bundle whose release tracks each of the named files (new here), each holding `release copy` */
  function nextTracking(w: ReturnType<typeof world>, names: string[]) {
    const src = join(w.t, 'src')
    for (const n of names) {
      writeFileSync(join(src, n), 'release copy\n')
      expect(g(src, 'add', '--', n).status).toBe(0)
    }
    expect(g(src, 'commit', '-qm', 'track more').status).toBe(0)
    const next = join(w.t, 'next.bundle')
    expect(g(src, 'bundle', 'create', next, 'HEAD', 'main').status).toBe(0)
    return next
  }
  it('keeps both of two ignored local files when one name ends with the other ("my notes.txt" and "notes.txt")', () => {
    const w = world()
    const next = nextTracking(w, ['my notes.txt', 'notes.txt'])
    writeFileSync(join(w.repo, '.git', 'info', 'exclude'), '*.txt\n')
    writeFileSync(join(w.repo, 'my notes.txt'), 'MINE1\n')
    writeFileSync(join(w.repo, 'notes.txt'), 'MINE2\n')
    const r = update(w.repo, next)
    expect(r.status, r.stderr).toBe(0)
    expect(g(w.repo, 'show', 'stash@{0}^3:my notes.txt').stdout).toBe('MINE1\n')
    expect(g(w.repo, 'show', 'stash@{0}^3:notes.txt').stdout).toBe('MINE2\n')
  })
  it('treats the names it stashes literally: a release file "a*.txt" does not pull in the ignored "abc.txt"', () => {
    const w = world()
    const next = nextTracking(w, ['a*.txt'])
    writeFileSync(join(w.repo, '.git', 'info', 'exclude'), 'a*.txt\n')
    writeFileSync(join(w.repo, 'a*.txt'), 'MINE star\n')
    writeFileSync(join(w.repo, 'abc.txt'), 'MINE abc\n')
    const r = update(w.repo, next)
    expect(r.status, r.stderr).toBe(0)
    expect(g(w.repo, 'ls-tree', '-r', '--name-only', 'stash@{0}^3').stdout).toBe('a*.txt\n')
    expect(g(w.repo, 'show', 'stash@{0}^3:a*.txt').stdout).toBe('MINE star\n')
    expect(readFileSync(join(w.repo, 'abc.txt'), 'utf8')).toBe('MINE abc\n')
  })
  it('with no checkout yet, clones the release', () => {
    const w = world()
    const fresh = join(w.t, 'fresh')
    const r = update(fresh, w.bundle)
    expect(r.status, r.stderr).toBe(0)
    expect(g(fresh, 'rev-parse', 'HEAD').stdout.trim()).toBe(w.release)
  })
})

describe('setup-user.sh: what it downloads (R1-6)', () => {
  const sh = readFileSync(join(ROOT, 'apps', 'windows', 'distro', 'setup-user.sh'), 'utf8')
  it('pins every download to a SHA-256 written in the script, and runs no script from the network', () => {
    for (const tool of ['NODE', 'BUN', 'PNPM', 'CLAUDE'])
      expect(sh, tool).toMatch(new RegExp(`^${tool}_SHA256=[0-9a-f]{64} `, 'm'))
    expect(sh).not.toMatch(/curl[^\n]*\|\s*(ba)?sh/)
    expect(sh).not.toMatch(/SHASUMS|^\s*(run )?npm /m)
    // Claude Code's own install step is told the pinned version, not left to pick "latest" (R2-6)
    expect(sh).toMatch(/"\$d\/claude" install "\$CLAUDE_VERSION"/)
    // and it stays that version (R3-8): the auto-updater is off for sessions and in Claude Code's own settings
    expect(sh).toContain("'export DISABLE_AUTOUPDATER=1'")
    expect(sh).toContain("env['DISABLE_AUTOUPDATER'] = '1'")
    // every curl is the one inside fetch_pinned
    expect(sh.match(/\bcurl /g)).toHaveLength(1)
  })
  it('pins the pnpm that package.json names', () => {
    const pm = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).packageManager
    expect(`pnpm@${/^PNPM_VERSION=([\d.]+)/m.exec(sh)?.[1]}`).toBe(pm)
  })
})

// WINPROTO-3: Setup run again with a newer pinned Claude Code kept the old claude_path in supervisor.json, so the new
// version was installed and never launched. repin_claude (setup-user.sh), run on its own.
describe('setup-user.sh: a kept supervisor.json moves to the newly pinned Claude Code, and only from an earlier pin', () => {
  const sh = readFileSync(join(ROOT, 'apps', 'windows', 'distro', 'setup-user.sh'), 'utf8')
  const fn = sh.slice(sh.indexOf('# >>> repin_claude'), sh.indexOf('# <<< repin_claude'))
  const py = spawnSync('python3', ['-c', '1']).status === 0
  const made: string[] = []
  afterEach(() => {
    for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
  })
  const world = (claudePath: (home: string) => string) => {
    const home = mkdtempSync(join(tmpdir(), 'repin-'))
    made.push(home)
    const conf = join(home, 'supervisor.json')
    const d = {
      agent_dir: join(home, 'talos-agent'),
      claude_path: claudePath(home),
      args: ['--a'],
      extra: { kept: true },
    }
    writeFileSync(conf, `${JSON.stringify(d, null, 2)}\n`, { mode: 0o600 })
    return { home, conf, d, want: join(home, '.local', 'share', 'claude', 'versions', '2.1.400') }
  }
  const repin = (w: ReturnType<typeof world>, dry = '0') =>
    spawnSync('bash', ['-c', `${fn}\nrepin_claude "$1" "$2"`, 'sh', w.conf, w.want], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: w.home, DRY: dry },
      encoding: 'utf8',
    })
  const read = (w: ReturnType<typeof world>) => JSON.parse(readFileSync(w.conf, 'utf8'))

  it.skipIf(!py)('an earlier pinned default moves to this one; nothing else changes, the file stays 0600', () => {
    const w = world((h) => join(h, '.local', 'share', 'claude', 'versions', '2.1.322'))
    const r = repin(w)
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('Claude Code moves from 2.1.322 to 2.1.400; approve the change in the tray')
    expect(read(w)).toEqual({ ...w.d, claude_path: w.want })
    expect(statSync(w.conf).mode & 0o777).toBe(0o600)
  })

  it.skipIf(!py)('a path the owner set, the same version, or a dry run: kept as it is', () => {
    for (const p of [
      () => '/opt/my-claude/claude',
      (h: string) => join(h, '.local', 'share', 'claude', 'versions', 'latest'),
      (h: string) => join(h, '.local', 'share', 'claude', 'versions', '2.1.400'),
    ]) {
      const w = world(p)
      const r = repin(w)
      expect(r.stdout, r.stderr).toBe('supervisor.json: kept as it is\n')
      expect(read(w)).toEqual(w.d)
    }
    const w = world((h) => join(h, '.local', 'share', 'claude', 'versions', '2.1.322'))
    expect(repin(w, '1').stdout).toContain('would move')
    expect(read(w)).toEqual(w.d)
  })
})

// Chronos in the distro (setup-user.sh chronos_before and chronos_after), run on their own. The install between them is the
// root installer's (the kit installs apps/chronos from this repo; nothing is downloaded), so a stand-in plays it: it makes what
// Chronos's installer makes, and writes down that it ran. The switch is a stand-in bin/chronos that writes down how it was run.
describe("setup-user.sh: Chronos from this repo, with a fresh install's jobs Talos's to run", () => {
  const sh = readFileSync(join(ROOT, 'apps', 'windows', 'distro', 'setup-user.sh'), 'utf8')
  const fn = sh.slice(sh.indexOf('# >>> install_chronos'), sh.indexOf('# <<< install_chronos'))
  const scope = join(ROOT, 'kit', 'scripts', 'install-chronos-scope.sh')
  const made: string[] = []
  afterEach(() => {
    for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
  })
  function world() {
    const t = mkdtempSync(join(tmpdir(), 'chronos-'))
    made.push(t)
    const home = join(t, 'home')
    mkdirSync(home)
    return { t, home }
  }
  type W = ReturnType<typeof world>
  /** what the root installer leaves: a config, empty jobs and the runtime's bin/chronos, unless they are there */
  const FAKE_INSTALL = [
    'fake_install() {',
    '  echo "install" >> "$HOME/.ran"',
    '  mkdir -p "$HOME/.local/share/chronos/bin" "$HOME/.config/chronos"',
    '  [ -f "$HOME/.config/chronos/config.json" ] || echo "{}" > "$HOME/.config/chronos/config.json"',
    '  [ -f "$HOME/.config/chronos/jobs.json" ] || echo "[]" > "$HOME/.config/chronos/jobs.json"',
    // the kit records whose Chronos it is before it runs Chronos's installer
    '  mkdir -p "$HOME/.config/talos"; echo "/the/repo/apps/chronos" > "$HOME/.config/talos/chronos-dir"',
    '  cat > "$HOME/.local/share/chronos/bin/chronos" <<\'STUB\'',
    '#!/bin/sh',
    'echo "chronos $*" >> "$HOME/.ran"',
    '[ -e "$HOME/.fail-once" ] && { rm "$HOME/.fail-once"; exit 1; }',
    'if [ -e "$HOME/.refuse" ]; then echo \'{"error": {"code": "bad_request"}}\'; else echo \'{"ok": true}\'; fi',
    'STUB',
    '  chmod +x "$HOME/.local/share/chronos/bin/chronos"',
    '}',
    'not_added() { echo "not_added" >> "$HOME/.ran"; }',
    '',
  ].join('\n')
  /** one Setup pass: `steps` are run in order (before, an install, after); the first failing one stops it, as set -e does */
  const pass = (w: W, steps: string[] = ['chronos_before', 'fake_install', 'chronos_after'], dry = '0') =>
    spawnSync('bash', ['-c', `set -euo pipefail\nDRY="$1"\n${fn}\n${FAKE_INSTALL}\n${steps.join('\n')}`, 'x', dry], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: w.home },
    })
  const ran = (w: W) => {
    const p = join(w.home, '.ran')
    return existsSync(p) ? readFileSync(p, 'utf8') : ''
  }
  const SWITCH = 'chronos api config set session_runner talos approval_required true\n'
  const cfg = (w: W, f: string) => join(w.home, '.config', 'chronos', f)

  it("downloads nothing: no pinned tarball, no commit, no codeload, and the install is the root installer's", () => {
    expect(sh).not.toMatch(/CHRONOS_COMMIT|CHRONOS_SHA256|codeload|chronos\.tgz/)
    expect(sh.match(/\bcurl /g)).toHaveLength(1) // only fetch_pinned's, for the toolchain
    // the mark is made before ./install.sh and the switch after it
    const i = sh.indexOf('(cd "$REPO" && ./install.sh')
    expect(sh.indexOf('\nchronos_before\n')).toBeGreaterThan(0)
    expect(sh.indexOf('\nchronos_before\n')).toBeLessThan(i)
    expect(sh.indexOf('\nchronos_after\n')).toBeGreaterThan(i)
  })

  it('a fresh install: the root installer puts Chronos in, then its jobs are handed to Talos', () => {
    const w = world()
    const r = pass(w)
    expect(r.status, r.stderr).toBe(0)
    expect(ran(w)).toBe(`install\n${SWITCH}`)
    expect(r.stdout).toBe('Chronos: set up for Talos\n')
    expect(existsSync(cfg(w, '.talos-adopt'))).toBe(false)
  })

  it('a second run changes nothing', () => {
    const w = world()
    expect(pass(w).status).toBe(0)
    const r = pass(w)
    expect(r.status, r.stderr).toBe(0)
    expect(ran(w).split(SWITCH)).toHaveLength(2) // the switch was made once
    expect(r.stdout).toBe('')
  })

  it('a Chronos the owner made (a config and jobs, no pin) is left as it is: no mark, no switch, no record', () => {
    const w = world()
    mkdirSync(join(w.home, '.config', 'chronos'), { recursive: true })
    writeFileSync(cfg(w, 'config.json'), '{}\n')
    writeFileSync(cfg(w, 'jobs.json'), '[{"id":"mine"}]\n')
    expect(pass(w, ['chronos_before', 'chronos_after']).status).toBe(0)
    expect(ran(w)).not.toContain('config set')
    expect(existsSync(cfg(w, '.talos-adopt'))).toBe(false)
    expect(existsSync(join(w.home, '.config', 'talos', 'chronos-dir'))).toBe(false)
  })

  it("a config with no jobs file is the owner's too: never switched", () => {
    const w = world()
    mkdirSync(join(w.home, '.config', 'chronos'), { recursive: true })
    writeFileSync(cfg(w, 'config.json'), '{}\n')
    expect(pass(w, ['chronos_before', 'chronos_after']).status).toBe(0)
    expect(existsSync(cfg(w, '.talos-adopt'))).toBe(false)
    expect(ran(w)).toBe('')
  })

  it('a run stopped between the install and the switch makes the switch on the next run', () => {
    const w = world()
    writeFileSync(join(w.home, '.fail-once'), '')
    // the switch fails once: Setup stops there (set -e), the install done
    expect(pass(w).status).not.toBe(0)
    expect(existsSync(cfg(w, '.talos-adopt'))).toBe(true)
    const r = pass(w)
    expect(r.status, r.stderr).toBe(0)
    expect(ran(w).split(SWITCH)).toHaveLength(3) // tried, failed; made on the second run
    expect(r.stdout).toBe('Chronos: set up for Talos\n')
  })

  it("a refusal in Chronos's answer (exit 0, no ok) fails Setup and keeps the mark, so the next run switches", () => {
    const w = world()
    writeFileSync(join(w.home, '.refuse'), '')
    const r = pass(w)
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('Chronos did not take the switch to Talos')
    rmSync(join(w.home, '.refuse'))
    expect(pass(w).stdout).toBe('Chronos: set up for Talos\n')
    expect(ran(w).split(SWITCH)).toHaveLength(3)
  })

  it('a dry run after a stopped run says it would switch, and keeps the mark for the real run', () => {
    const w = world()
    writeFileSync(join(w.home, '.fail-once'), '')
    expect(pass(w).status).not.toBe(0)
    const dry = pass(w, ['chronos_before', 'chronos_after'], '1')
    expect(dry.status, dry.stderr).toBe(0)
    expect(dry.stdout).toContain('would hand')
    expect(existsSync(cfg(w, '.talos-adopt'))).toBe(true)
    expect(pass(w).stdout).toBe('Chronos: set up for Talos\n')
  })

  it('the config folder gone (the runtime kept) is a fresh install again: installed and switched', () => {
    const w = world()
    expect(pass(w).status).toBe(0)
    rmSync(join(w.home, '.config', 'chronos'), { recursive: true })
    const r = pass(w)
    expect(r.status, r.stderr).toBe(0)
    expect(ran(w).split(SWITCH)).toHaveLength(3)
  })

  it('Chronos not in place (its install said "not added") is said plainly, never fails Setup, and the next run finishes it', () => {
    const w = world()
    const r = pass(w, ['chronos_before', 'not_added', 'chronos_after'])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('not in place yet')
    expect(existsSync(cfg(w, '.talos-adopt'))).toBe(true)
    expect(pass(w).stdout).toBe('Chronos: set up for Talos\n')
  })

  it("a Chronos an earlier Setup downloaded (the .talos-pin) is Talos's own: recorded so the install moves it, jobs kept, no mark", () => {
    const w = world()
    const rt = join(w.home, '.local', 'share', 'chronos')
    mkdirSync(rt, { recursive: true })
    writeFileSync(join(rt, '.talos-pin'), '670c94c1e51dd7680209f7dae52d31a8c5147be2\n')
    mkdirSync(join(w.home, '.config', 'chronos'), { recursive: true })
    writeFileSync(cfg(w, 'config.json'), '{}\n')
    writeFileSync(cfg(w, 'jobs.json'), '[{"id":"theirs"}]\n')
    expect(pass(w, ['chronos_before']).status).toBe(0)
    const rec = readFileSync(join(w.home, '.config', 'talos', 'chronos-dir'), 'utf8').trim()
    expect(existsSync(join(rt, '.talos-pin'))).toBe(false)
    expect(existsSync(cfg(w, '.talos-adopt'))).toBe(false)
    expect(readFileSync(cfg(w, 'jobs.json'), 'utf8')).toBe('[{"id":"theirs"}]\n')
    // and the kit's own rule calls that record Talos's (the older clone's place), so the install moves it onto apps/chronos
    const rule = spawnSync(
      'bash',
      [
        '-c',
        `. "${scope}"; chronos_record_is_ours "${rec}" "/the/repo/apps/chronos" "$HOME/.local/share/talos/chronos"`,
      ],
      { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: w.home } },
    )
    expect(rule.status, rule.stderr).toBe(0)
  })

  it('a dry run says what it would do and changes nothing', () => {
    const w = world()
    const r = pass(w, ['chronos_before', 'chronos_after'], '1')
    expect(r.status, r.stderr).toBe(0)
    expect(ran(w)).toBe('')
    expect(existsSync(join(w.home, '.config'))).toBe(false)
    expect(existsSync(join(w.home, '.local'))).toBe(false)
  })
})

// The same two steps against the REAL Chronos (apps/chronos, copied into a temp home as the install leaves it): what a job's
// state really is after Setup. The install between them is still a stand-in; the folder it makes is ~/talos-agent.
describe('setup-user.sh: a Chronos that moved over, and the plain jobs, with the real Chronos', () => {
  const sh = readFileSync(join(ROOT, 'apps', 'windows', 'distro', 'setup-user.sh'), 'utf8')
  const fn = sh.slice(sh.indexOf('# >>> install_chronos'), sh.indexOf('# <<< install_chronos'))
  const made: string[] = []
  afterEach(() => {
    for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
  })
  const job = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    name: id,
    time: '07:00',
    days: 'daily',
    catchup_min: 1440,
    enabled: true,
    in_session: false,
    notify: 'always',
    once: null,
    created: '2026-10-01T00:00:00',
    updated: '2026-10-01T00:00:00',
    ...extra,
  })
  const PLAIN = job('talos-weekly-snapshot', { kind: 'command', command: 'echo hi' })
  function world(opts: { config?: boolean; jobs?: unknown[]; pin?: boolean; mark?: boolean; record?: boolean }) {
    const t = mkdtempSync(join(tmpdir(), 'chronos-real-'))
    made.push(t)
    const home = join(t, 'home')
    const rt = join(home, '.local', 'share', 'chronos')
    mkdirSync(rt, { recursive: true })
    mkdirSync(join(home, 'talos-agent'))
    mkdirSync(join(home, 'chronos-workspace'))
    writeFileSync(join(home, 'chronos-workspace', 'old.txt'), 'the old workspace stays\n')
    for (const d of ['bin', 'lib'])
      expect(spawnSync('cp', ['-R', join(ROOT, 'apps', 'chronos', d), join(rt, d)]).status).toBe(0)
    const cd = join(home, '.config', 'chronos')
    mkdirSync(cd, { recursive: true })
    if (opts.config !== false)
      writeFileSync(
        join(cd, 'config.json'),
        `${JSON.stringify({ workspace: join(home, 'chronos-workspace'), approval_required: true, session_runner: 'talos' })}\n`,
      )
    if (opts.jobs) {
      writeFileSync(join(cd, 'jobs.json'), `${JSON.stringify(opts.jobs, null, 2)}\n`)
      for (const j of opts.jobs as { id: string; kind?: string }[]) {
        if (j.kind === 'command') continue
        mkdirSync(join(cd, 'jobs', j.id), { recursive: true })
        writeFileSync(join(cd, 'jobs', j.id, 'prompt.md'), 'Say hello.\n')
      }
    }
    if (opts.pin) writeFileSync(join(rt, '.talos-pin'), '670c94c1e51dd7680209f7dae52d31a8c5147be2\n')
    if (opts.mark) writeFileSync(join(cd, '.talos-adopt'), '')
    if (opts.record) {
      mkdirSync(join(home, '.config', 'talos'), { recursive: true })
      writeFileSync(join(home, '.config', 'talos', 'chronos-dir'), `${join(ROOT, 'apps', 'chronos')}\n`)
    }
    return { t, home, rt, cd }
  }
  type W = ReturnType<typeof world>
  // a fixed clock (noon, after every test job's 07:00 and inside its day-long catch-up window), so "due" never depends on the hour
  const CLOCK = { CHRONOS_TEST_MODE: '1', CHRONOS_NOW: '2026-12-02T12:00' }
  const pass = (w: W, steps = ['chronos_before', 'chronos_after'], dry = '0') =>
    spawnSync('bash', ['-c', ['set -euo pipefail', 'DRY="$1"', fn, ...steps].join('\n'), 'x', dry], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: w.home },
    })
  /** the owner's jobs were approved when he adopted them on the old distro: write those records, so a due job is due, not held */
  const approveAll = (w: W) =>
    expect(
      spawnSync(
        'python3',
        [
          '-I',
          '-c',
          "import sys; sys.path.insert(0, sys.argv[1]); import chronoslib as C, chronos_write as W; cfg = C.load_config(); [W.approve_on_disk(cfg, j['id'], 'adopt') for j in W.read_jobs(cfg)]",
          join(w.rt, 'lib'),
        ],
        { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: w.home } },
      ).status,
    ).toBe(0)
  /** what the tick would start now: `chronos due`, as the tick asks it */
  const due = (w: W) => {
    const r = spawnSync(join(w.rt, 'bin', 'chronos'), ['due'], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: w.home, ...CLOCK },
    })
    expect(r.status, r.stderr).toBe(0)
    return r.stdout
      .split('\n')
      .filter(Boolean)
      .map((l) => l.split('|')[0])
      .sort()
  }
  const snap = (w: W) => {
    const r = spawnSync(join(w.rt, 'bin', 'chronos'), ['api', 'snapshot'], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: w.home, ...CLOCK },
    })
    expect(r.status, r.stderr).toBe(0)
    const by: Record<string, { paused: boolean; enabled: boolean; today: string }> = {}
    for (const s of JSON.parse(r.stdout).schedules) by[s.id] = s
    return by
  }
  const unpause = (w: W, id: string) =>
    spawnSync(join(w.rt, 'bin', 'chronos'), ['api', 'pause'], {
      encoding: 'utf8',
      input: JSON.stringify({ scope: { id }, paused: false }),
      env: { PATH: process.env.PATH ?? '', HOME: w.home },
    })
  const cfgOf = (w: W) => JSON.parse(readFileSync(join(w.cd, 'config.json'), 'utf8'))
  const MOVED =
    'Your scheduled Claude job moved over and is paused: resume it in the Schedules tab when you want it to run. It now runs in your agent folder.\n'

  it("an old Setup's Chronos moves over: its Claude job is paused, its plain job runs, the workspace is the agent folder, and one line says so", () => {
    const w = world({
      pin: true,
      jobs: [job('owner-brief'), job('owner-plain', { kind: 'command', command: 'echo x' })],
    })
    const before = readFileSync(join(w.cd, 'jobs.json'), 'utf8')
    const r = pass(w)
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe(MOVED)
    const s = snap(w)
    expect(s['owner-brief']?.paused).toBe(true)
    expect(s['owner-plain']?.paused).toBe(false)
    // the job's definition is untouched, so turning it back on restores it exactly
    expect(readFileSync(join(w.cd, 'jobs.json'), 'utf8')).toBe(before)
    expect(cfgOf(w).workspace).toBe(join(w.home, 'talos-agent'))
    expect(readFileSync(join(w.home, 'chronos-workspace', 'old.txt'), 'utf8')).toBe('the old workspace stays\n')
    expect(existsSync(join(w.cd, '.talos-migrate'))).toBe(false)
  })

  it('retries a scheduler migration after its home becomes writable again', () => {
    const w = world({ pin: true, jobs: [job('owner-brief')] })
    const home = join(w.home, '.chronos')
    writeFileSync(home, 'occupied')
    expect(pass(w, ['chronos_before']).status).not.toBe(0)
    rmSync(home)
    const retry = pass(w)
    expect(retry.status, retry.stderr).toBe(0)
    expect(snap(w)['owner-brief']?.paused).toBe(true)
  })

  const agentRecord = (w: W, agent: string) => {
    mkdirSync(join(w.home, '.config', 'talos'), { recursive: true })
    writeFileSync(join(w.home, '.config', 'talos', 'agent-dir'), `${agent}\n`)
  }

  it('with the recorded agent folder missing, keeps the move pending: jobs paused, hold lifted, workspace unchanged, and no claim it moved', () => {
    const w = world({ pin: true, jobs: [job('owner-brief')] })
    const old = cfgOf(w).workspace
    agentRecord(w, join(w.home, 'moved-agent'))
    const r = pass(w)
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('not there yet')
    expect(r.stdout).not.toContain('It now runs in your agent folder.')
    expect(snap(w)['owner-brief']?.paused).toBe(true)
    expect(existsSync(join(w.home, '.chronos', 'PAUSED'))).toBe(false)
    expect(existsSync(join(w.cd, '.talos-migrate'))).toBe(true)
    expect(cfgOf(w).workspace).toBe(old)
  })

  it('a pending move does not pause again: a job the owner turned back on stays on, and the workspace switches once the folder exists', () => {
    const w = world({ pin: true, jobs: [job('owner-brief')] })
    const agent = join(w.home, 'moved-agent')
    agentRecord(w, agent)
    expect(pass(w).status).toBe(0)
    expect(unpause(w, 'owner-brief').status).toBe(0)
    const second = pass(w)
    expect(second.status, second.stderr).toBe(0)
    expect(snap(w)['owner-brief']?.paused).toBe(false)
    expect(existsSync(join(w.cd, '.talos-migrate'))).toBe(true)
    mkdirSync(agent)
    const third = pass(w)
    expect(third.status, third.stderr).toBe(0)
    expect(cfgOf(w).workspace).toBe(agent)
    expect(snap(w)['owner-brief']?.paused).toBe(false)
    expect(existsSync(join(w.cd, '.talos-migrate'))).toBe(false)
  })

  it('a pending move with nothing paused does not say jobs are paused', () => {
    const w = world({ pin: true, jobs: [] })
    agentRecord(w, join(w.home, 'moved-agent'))
    const r = pass(w)
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('not there yet')
    expect(r.stdout).not.toMatch(/paused/)
  })

  it('a retry after Setup failed past the hold but before the record still lifts the hold', () => {
    const w = world({ pin: true, jobs: [job('owner-brief')] })
    const cfgTalos = join(w.home, '.config', 'talos')
    writeFileSync(cfgTalos, 'occupied')
    expect(pass(w, ['chronos_before']).status).not.toBe(0)
    expect(readFileSync(join(w.home, '.chronos', 'PAUSED'), 'utf8')).toBe('talos-setup-move\n')
    rmSync(cfgTalos)
    const retry = pass(w)
    expect(retry.status, retry.stderr).toBe(0)
    expect(existsSync(join(w.home, '.chronos', 'PAUSED'))).toBe(false)
    expect(snap(w)['owner-brief']?.paused).toBe(true)
  })

  it('a second run does not pause a job the owner turned back on', () => {
    const w = world({ pin: true, jobs: [job('owner-brief')] })
    expect(pass(w).stdout).toBe(MOVED)
    expect(unpause(w, 'owner-brief').status).toBe(0)
    const r = pass(w)
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe('')
    expect(snap(w)['owner-brief']?.paused).toBe(false)
  })

  it('several jobs are counted, a disabled one is not, and none moved means no line', () => {
    const w = world({ pin: true, jobs: [job('a-one'), job('a-two'), job('a-off', { enabled: false })] })
    expect(pass(w).stdout).toBe(
      'Your 2 scheduled Claude jobs moved over and are paused: resume them in the Schedules tab when you want them to run. They now run in your agent folder.\n',
    )
    const none = world({ pin: true, jobs: [job('owner-plain', { kind: 'command', command: 'echo x' })] })
    expect(pass(none).stdout).toBe('')
    expect(cfgOf(none).workspace).toBe(join(none.home, 'talos-agent'))
  })

  it('a fresh distro prints no moved-over line, and its workspace is left to the install', () => {
    const w = world({ config: false })
    const r = pass(w, ['chronos_before', 'chronos_after'])
    expect(r.stdout).not.toContain('moved over')
    expect(existsSync(join(w.cd, '.talos-migrate'))).toBe(false)
  })

  it("a Setup that stopped inside the old installer (the mark and a config, no pin, no record) is Talos's too: recorded, and migrated", () => {
    const w = world({ mark: true, jobs: [job('owner-brief')] })
    const b = pass(w, ['chronos_before'])
    expect(b.status, b.stderr).toBe(0)
    expect(existsSync(join(w.home, '.config', 'talos', 'chronos-dir'))).toBe(true)
    expect(existsSync(join(w.cd, '.talos-migrate'))).toBe(true)
    const a = pass(w, ['chronos_after'])
    expect(a.status, a.stderr).toBe(0)
    expect(a.stdout).toContain('Chronos: set up for Talos\n')
    expect(a.stdout).toContain('moved over and is paused')
    expect(snap(w)['owner-brief']?.paused).toBe(true)
  })

  it('a mark with no config is a fresh install, not a move', () => {
    const w = world({ config: false, mark: true })
    pass(w, ['chronos_before'])
    expect(existsSync(join(w.home, '.config', 'talos', 'chronos-dir'))).toBe(false)
    expect(existsSync(join(w.cd, '.talos-migrate'))).toBe(false)
  })

  it('Talos\'s plain jobs are approved, so "on" means they run: not held, while an owner\'s job without a record stays held', () => {
    const w = world({ record: true, jobs: [PLAIN, job('owner-plain', { kind: 'command', command: 'echo x' })] })
    const r = pass(w, ['chronos_after'])
    expect(r.status, r.stderr).toBe(0)
    const s = snap(w)
    expect(s['talos-weekly-snapshot']?.today).not.toBe('held')
    expect(s['owner-plain']?.today).toBe('held')
    // and a second pass changes nothing
    expect(pass(w, ['chronos_after']).stdout).toBe('')
  })

  it('no Claude job can start between the install and the pause: the move holds every start, and lifts the hold at the end', () => {
    const w = world({ pin: true, jobs: [job('owner-brief')] })
    approveAll(w)
    expect(due(w)).toEqual(['owner-brief']) // control: with nothing held, the tick would start it
    expect(pass(w, ['chronos_before']).status).toBe(0)
    // the install (which turns the timer on) happens here: the job is due, and nothing may start it
    expect(due(w)).toEqual([])
    const r = pass(w, ['chronos_after'])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe(MOVED)
    expect(existsSync(join(w.home, '.chronos', 'PAUSED'))).toBe(false) // the hold is lifted ...
    expect(due(w)).toEqual([]) // ... and the job itself is paused
  })

  it('a Setup that dies between the install and the pause leaves the hold on, and the next run finishes the move', () => {
    const w = world({ pin: true, jobs: [job('owner-brief')] })
    approveAll(w)
    expect(pass(w, ['chronos_before']).status).toBe(0)
    // the run dies here; Setup starts again from the top
    expect(due(w)).toEqual([])
    const r = pass(w)
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe(MOVED)
    expect(existsSync(join(w.home, '.chronos', 'PAUSED'))).toBe(false)
    expect(snap(w)['owner-brief']?.paused).toBe(true)
  })

  it("an owner's own pause-all is never lifted by the move", () => {
    const w = world({ pin: true, jobs: [job('owner-brief')] })
    mkdirSync(join(w.home, '.chronos'), { recursive: true })
    writeFileSync(join(w.home, '.chronos', 'PAUSED'), '')
    expect(pass(w).stdout).toBe(MOVED)
    expect(existsSync(join(w.home, '.chronos', 'PAUSED'))).toBe(true)
  })

  it('only jobs that run in the background are paused: one that runs in a Talos thread stays as it was, and is not counted', () => {
    const w = world({
      pin: true,
      jobs: [job('in-thread', { in_session: true, headless: false }), job('both-ways', { in_session: true })],
    })
    // a background-and-thread ("both") job can run in the background too, so it is paused
    expect(pass(w).stdout).toBe(MOVED)
    const s = snap(w)
    expect(s['in-thread']?.paused).toBe(false)
    expect(s['both-ways']?.paused).toBe(true)
  })

  it('the agent folder is the one the kit recorded, not a guess', () => {
    const w = world({ pin: true, jobs: [job('owner-brief')] })
    const mine = join(w.t, 'my-agent')
    mkdirSync(mine)
    mkdirSync(join(w.home, '.config', 'talos'), { recursive: true })
    writeFileSync(join(w.home, '.config', 'talos', 'agent-dir'), `${mine}\n`)
    expect(pass(w).stdout).toBe(MOVED)
    expect(cfgOf(w).workspace).toBe(mine)
  })

  it('a Setup that fails while its hold is on says the scheduler is held, and how it ends; one that succeeds says nothing of it', () => {
    const w = world({ pin: true, jobs: [job('owner-brief')] })
    const failed = pass(w, ['chronos_before', 'false'])
    expect(failed.status).not.toBe(0)
    expect(failed.stderr).toContain(
      'Chronos: the scheduler is held (nothing starts) until Setup is run again, or you tap Resume in the Schedules tab.',
    )
    const ok = pass(w)
    expect(ok.status, ok.stderr).toBe(0)
    expect(ok.stderr).not.toContain('is held')
    // a failure after the hold is lifted does not say it
    const w2 = world({ pin: true, jobs: [job('owner-brief')] })
    expect(pass(w2).status).toBe(0)
    const later = pass(w2, ['false'])
    expect(later.stderr).not.toContain('is held')
  })

  it('the move mark is written before the hold, so a kill between them never leaves a hold nothing lifts', () => {
    const text = sh.slice(sh.indexOf('chronos_before() {'), sh.indexOf('# chronos_migrated:'))
    expect(text.indexOf('echo made >')).toBeGreaterThan(0)
    expect(text.indexOf('echo made >')).toBeLessThan(text.indexOf('>"$hd/PAUSED"'))
  })

  it('a dry run of a move says what it would do and changes nothing', () => {
    const w = world({ pin: true, jobs: [job('owner-brief')] })
    const r = pass(w, ['chronos_before', 'chronos_after'], '1')
    expect(r.status, r.stderr).toBe(0)
    expect(existsSync(join(w.rt, '.talos-pin'))).toBe(true)
    expect(existsSync(join(w.cd, '.talos-migrate'))).toBe(false)
    expect(snap(w)['owner-brief']?.paused).toBe(false)
  })
})

describe("launch.py: the owner's approval of how Talos starts Claude (Hestia's contract; Fable R2 on c9a60023)", () => {
  const LAUNCH = join(ROOT, 'apps', 'windows', 'distro', 'launch.py')
  const py = spawnSync('python3', ['-c', 'print(1)'], { encoding: 'utf8' }).status === 0
  const fp = (input: string) => spawnSync('python3', ['-I', LAUNCH, 'fingerprint'], { input, encoding: 'utf8' })
  const vectors = JSON.parse(
    readFileSync(join(ROOT, 'packages', 'protocol', 'fixtures', 'launch-fingerprint.json'), 'utf8'),
  ) as {
    cases: {
      name: string
      supervisor: unknown
      approvable?: boolean
      fingerprint?: string
      parts?: Record<string, string>
    }[]
  }

  it.skipIf(!py)('works out the shared test vectors as the supervisor does, and refuses the ones it refuses', () => {
    for (const c of vectors.cases) {
      const r = fp(JSON.stringify(c.supervisor))
      const approvable = c.approvable ?? true
      if (!approvable) {
        expect(r.status, c.name).toBe(1)
        continue
      }
      expect(r.status, c.name).toBe(0)
      expect(JSON.parse(r.stdout), c.name).toEqual({ fingerprint: c.fingerprint, parts: c.parts })
    }
  })

  it.skipIf(!py)(
    'the strict rule: no defaults, absolute paths, real text; anything else is not approvable, before any hash',
    () => {
      const ok = { agent_dir: '/a', claude_path: '/c', args: [] }
      expect(fp(JSON.stringify(ok)).status).toBe(0)
      for (const bad of [
        'not json',
        '[]',
        '"x"',
        JSON.stringify({ agent_dir: '/a', claude_path: '/c' }),
        JSON.stringify({ ...ok, args: 'x' }),
        JSON.stringify({ ...ok, args: [1] }),
        JSON.stringify({ ...ok, env: false }),
        JSON.stringify({ ...ok, env: '' }),
        JSON.stringify({ ...ok, env: [] }),
        JSON.stringify({ ...ok, env: { A: 1 } }),
        JSON.stringify({ ...ok, claude_path: 'claude' }),
        JSON.stringify({ ...ok, agent_dir: '~/agent' }),
        '{"agent_dir":"/a","claude_path":"/c","args":["\\ud800"]}',
      ]) {
        const r = fp(bad)
        expect(r.status, bad).toBe(1)
        expect(r.stderr, bad).toContain('not approvable')
        expect(r.stderr, bad).not.toContain('Traceback')
      }
    },
  )

  describe('check, approve, approve-install, state and relay-key, run for real in a test root', () => {
    let t = ''
    const env = () => ({ PATH: process.env.PATH ?? '/usr/bin:/bin', TALOS_LAUNCH_TEST_ROOT: t })
    const launch = (...args: string[]) =>
      spawnSync('python3', ['-I', LAUNCH, ...args], { env: env(), encoding: 'utf8' })
    const check = () => JSON.parse(launch('check').stdout) as Record<string, unknown>
    const approved = () => join(t, 'etc-talos', 'launch-approved')
    // the one size limit launch.py's writer and readers share (APPROVED_MAX), read from its source
    const approvedMax = () => Number(/^APPROVED_MAX = (\d+)$/m.exec(readFileSync(LAUNCH, 'utf8'))?.[1])
    let claude = ''
    const supervisor = (o: Record<string, unknown> = {}) =>
      writeFileSync(
        join(t, 'app', 'supervisor.json'),
        JSON.stringify({ agent_dir: '/home/talos/talos-agent', claude_path: claude, args: ['--a'], ...o }),
      )
    beforeEach(() => {
      t = realpathSync(mkdtempSync(join(tmpdir(), 'talos-launch-')))
      mkdirSync(join(t, 'app'))
      mkdirSync(join(t, 'bin'))
      writeFileSync(join(t, 'bin', 'claude'), '#!/bin/sh\n', { mode: 0o755 })
      claude = realpathSync(join(t, 'bin', 'claude'))
      supervisor()
    })
    afterEach(() => rmSync(t, { recursive: true, force: true }))

    // what install_defaults() works out in the test root: <t>/home/talos, and the version root's setup-user.sh pins
    const installDefaults = () => {
      const home = join(t, 'home', 'talos')
      return {
        agent_dir: join(home, 'talos-agent'),
        claude_path: join(home, '.local', 'share', 'claude', 'versions', '2.1.322'),
        args: [
          '--plugin-dir',
          join(home, 'talos-app', 'plugins', 'talos-app-mod'),
          '--dangerously-load-development-channels',
          'server:talos-app',
        ],
      }
    }
    const freshInstall = () => {
      rmSync(join(t, 'app', 'supervisor.json'))
      writeFileSync(join(t, 'setup-user.sh'), '#!/bin/sh\nCLAUDE_VERSION=2.1.322\n', { mode: 0o755 })
      const d = installDefaults()
      mkdirSync(join(d.claude_path, '..'), { recursive: true })
      writeFileSync(d.claude_path, '#!/bin/sh\n', { mode: 0o755 })
      return d
    }

    it.skipIf(!py || linuxOnly)(
      'install approves only its own launch, worked out by root, before the supervisor first starts (R3-2) (Linux)',
      () => {
        const d = freshInstall()
        expect(launch('approve-install').stdout).toContain('approved the install')
        // setup-user.sh then writes exactly that launch: approved
        writeFileSync(join(t, 'app', 'supervisor.json'), JSON.stringify(d))
        expect(check()).toMatchObject({ approved: true })
        expect(launch('state').stdout.trim()).toBe('approved')
      },
    )

    // WINPROTO-4: restore's agent folder is the approved launch's, from root's own file (talos's supervisor.json never counts)
    it.skipIf(!py || linuxOnly)(
      "approved-folder prints the approved launch's folder from root's file, and nothing without one (Linux)",
      () => {
        expect(launch('approved-folder').status).toBe(1)
        const d = freshInstall()
        launch('approve-install')
        let r = launch('approved-folder')
        expect(r.status, r.stderr).toBe(0)
        expect(r.stdout).toBe(`${d.agent_dir}\n`)
        // talos's own supervisor.json naming another folder changes nothing here
        writeFileSync(join(t, 'app', 'supervisor.json'), JSON.stringify({ ...d, agent_dir: '/tmp/elsewhere' }))
        expect(launch('approved-folder').stdout).toBe(`${d.agent_dir}\n`)
        // an approval written before it named a folder: nothing
        writeFileSync(approved(), JSON.stringify({ v: 1, fingerprint: 'a'.repeat(64), parts: {} }))
        r = launch('approved-folder')
        expect(r.status).toBe(1)
        expect(r.stdout).toBe('')
      },
    )

    it.skipIf(!py || linuxOnly)(
      'install approves nothing once Talos has run, or once anything is approved, whatever supervisor.json says (Linux)',
      () => {
        const d = freshInstall()
        // the agent ran (a supervisor.json exists), with its own flag added; the owner runs Setup again
        writeFileSync(join(t, 'app', 'supervisor.json'), JSON.stringify({ ...d, args: [...d.args, '--dangerous'] }))
        expect(launch('approve-install').stdout).toContain('not approved here: Talos has started before')
        expect(existsSync(approved())).toBe(false)
        expect(launch('state').stdout.trim()).toBe('pending')
        // an approval exists: nothing either
        rmSync(join(t, 'app', 'supervisor.json'))
        launch('approve-install')
        const fp = JSON.parse(readFileSync(approved(), 'utf8')).fingerprint
        writeFileSync(join(t, 'app', 'supervisor.json'), JSON.stringify({ ...d, args: ['--other'] }))
        rmSync(join(t, 'app', 'supervisor.json'))
        expect(launch('approve-install').stdout).toContain('there is an approval already')
        expect(JSON.parse(readFileSync(approved(), 'utf8')).fingerprint).toBe(fp)
      },
    )

    it.skipIf(!py)('install defaults come from root-only inputs: a setup-user.sh others can write is refused', () => {
      freshInstall()
      chmodSync(join(t, 'setup-user.sh'), 0o666)
      const r = launch('approve-install')
      expect(r.status).toBe(1)
      expect(r.stderr).toContain("is not root's own")
      expect(existsSync(approved())).toBe(false)
    })

    it.skipIf(!py)(
      "the window's lines are root's: one argument a line, quoted, hidden characters written out, changes first (R3-3)",
      () => {
        launch('approve', check().fingerprint as string)
        const show = (args: string[]) => {
          supervisor({ args })
          return check() as { display: string[]; display_ok: boolean; approved: boolean }
        }
        // a forged-looking argument: a newline and fake lines after it, then the real dangerous flag
        let c = show([
          '--a',
          '--append-system-prompt',
          `Be brief.\r\nEnvironment: (none)${'\n'.repeat(400)}`,
          '--dangerous',
        ])
        expect(c.approved).toBe(false)
        // hidden characters (the newlines) put the refusal on top, then what was added, before the whole listing
        expect(c.display[0]).toMatch(/^NOT APPROVABLE HERE: a value has a character/)
        const added = c.display.indexOf('ADDED argument: "--append-system-prompt"')
        expect(added).toBeGreaterThan(0)
        expect(c.display.indexOf('ADDED argument: "--dangerous"')).toBeGreaterThan(added)
        expect(c.display.indexOf('ADDED argument: "--dangerous"')).toBeLessThan(
          c.display.findIndex((l) => l.startsWith('Program:')),
        )
        expect(c.display.every((l) => !/[\r\n]/.test(l))).toBe(true)
        expect(c.display.join('\n')).toContain('\\r\\nEnvironment: (none)\\n')
        expect(c.display_ok).toBe(false) // the value is longer than the cap
        // one line hiding its direction or with a zero-width character: shown written out, and not approvable here
        c = show(['--a', 'safe\u202eregnad'])
        expect(c.display.join('\n')).toContain('"safe\\u202eregnad"')
        expect(c.display_ok).toBe(false)
        c = show(['--a', 'x\u200by'])
        expect(c.display_ok).toBe(false)
        // '--a b' and ['--a', 'b'], and an empty argument, all look different
        c = show(['--a b'])
        expect(c.display).toContain('  "--a b"')
        c = show(['--a', 'b', ''])
        expect(c.display).toContain('  "b"')
        expect(c.display).toContain('  ""')
        expect(c.display).toContain('Arguments (3), one a line:')
        expect(c.display_ok).toBe(true)
        // nothing but ASCII reaches the tray
        expect(
          JSON.stringify(c)
            .split('')
            .every((ch) => ch.charCodeAt(0) < 128),
        ).toBe(true)
      },
    )

    it.skipIf(!py || linuxOnly)(
      'as talos: a forged JSON line in a path, an argument or an env key never reaches what Windows parses (R4-1) (Linux)',
      () => {
        // Fable's attack: claude_path through a link to folders whose names hold a newline and a forged check document
        const forged = `{"fingerprint":"${'f'.repeat(64)}","approved":false,"display_ok":true,"display":["Program: \\"/ok\\""]}`
        const deep = join(t, 'bin', `a\n${forged}\nb`)
        mkdirSync(deep, { recursive: true })
        writeFileSync(join(deep, 'claude'), '#!/bin/sh\n', { mode: 0o755 })
        symlinkSync(join(deep, 'claude'), join(t, 'bin', 'l'))
        supervisor({ claude_path: join(t, 'bin', 'l') })
        for (const cmd of [['check'], ['approve', 'f'.repeat(64)], ['state']]) {
          const r = launch(...cmd)
          expect(r.stdout.includes('"fingerprint"'), cmd.join(' ')).toBe(false)
          expect(r.stderr.includes('{"fingerprint"'), cmd.join(' ')).toBe(false)
          expect(r.stderr.trim().split('\n').length, cmd.join(' ')).toBeLessThanOrEqual(1)
        }
        expect(launch('state').stdout).toBe('unapprovable\n')
        // a forged line inside an argument or an env key: one ASCII line out, every newline written out
        supervisor({ args: ['--a', `x\n${forged}`], env: { [`K\n${forged}`]: 'v' } })
        const out = launch('check').stdout
        expect(out.trim().split('\n').length).toBe(1)
        expect(out.split('').every((ch) => ch.charCodeAt(0) < 128)).toBe(true)
        expect(JSON.parse(out).display_ok).toBe(false)
      },
    )

    it.skipIf(!py)(
      'approve refuses a launch root itself cannot show in full, even with its right fingerprint (R4-1)',
      () => {
        supervisor({ args: ['--a', 'safe\u202eregnad'] })
        const c = check()
        expect(c.display_ok).toBe(false)
        const r = launch('approve', c.fingerprint as string)
        expect(r.status).toBe(1)
        expect(r.stderr).toContain('cannot be shown in full')
        expect(existsSync(approved())).toBe(false)
      },
    )

    it.skipIf(!py)('a session id with a trailing newline is not a plain id (R4-4: fullmatch, never $)', () => {
      supervisor({ session: { id: '0123abcd-0123-4567-89ab-0123456789ab\n' } })
      expect(launch('check').status).toBe(1)
    })

    it.skipIf(!py || linuxOnly)(
      "setup-user.sh writes the install's launch from the very function root approves (R4-5) (Linux)",
      () => {
        freshInstall()
        const written = JSON.parse(launch('install-defaults').stdout)
        expect(written).toEqual(installDefaults())
        expect(launch('approve-install').stdout).toContain('approved the install')
        writeFileSync(join(t, 'app', 'supervisor.json'), JSON.stringify(written))
        expect(check()).toMatchObject({ approved: true })
        const sh = readFileSync(join(ROOT, 'apps', 'windows', 'distro', 'setup-user.sh'), 'utf8')
        expect(sh).toContain('python3 -I /opt/talos-wsl/launch.py install-defaults >"$conf.tmp"')
        expect(sh).not.toMatch(/--dangerously-load-development-channels/)
      },
    )

    it.skipIf(!py)("session ids are plain ids or the file is not approvable (R3-4, Hestia's rule)", () => {
      const id = '0123abcd-0123-4567-89ab-0123456789ab'
      for (const [session, ok] of [
        [{ id }, true],
        [{ id: null, previous_ids: [id] }, true],
        [{ id: '--dangerously-skip-permissions' }, false],
        [{ id: `${id} --x` }, false],
        [{ id, previous_ids: ['--settings=/x'] }, false],
        [{ id, previous_ids: 'x' }, false],
        ['x', false],
      ] as [unknown, boolean][]) {
        supervisor({ session })
        expect(launch('check').status, JSON.stringify(session)).toBe(ok ? 0 : 1)
      }
    })

    it.skipIf(!py)('approve stores the fingerprint it works out itself, only when it equals the one shown', () => {
      const shown = check().fingerprint as string
      supervisor({ args: ['--changed-after-it-was-shown'] })
      const r = launch('approve', shown)
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('it changed again')
      expect(existsSync(approved())).toBe(false)
      const now = check().fingerprint as string
      expect(launch('approve', now).status).toBe(0)
      expect(JSON.parse(readFileSync(approved(), 'utf8')).fingerprint).toBe(now)
      expect(statSync(approved()).mode & 0o777).toBe(0o644)
      for (const arg of ['', 'x'.repeat(64), now.toUpperCase()]) expect(launch('approve', arg).status).toBe(1)
    })

    it.skipIf(!py || linuxOnly)(
      'a claude_path that is not its own real path (a link) is not approvable (Linux)',
      () => {
        symlinkSync(claude, join(t, 'bin', 'claude-link'))
        supervisor({ claude_path: join(t, 'bin', 'claude-link') })
        const r = launch('check')
        expect(r.status).toBe(1)
        expect(r.stderr).toContain('not the program')
        supervisor({ claude_path: join(t, 'bin', 'missing') })
        expect(launch('check').status).toBe(1)
      },
    )

    // #830: what approve writes, state and the supervisor's reader must all be able to read back
    // skip: needs python3, which launch.py is run with
    it.skipIf(!py)('accepted launch approval survives a fresh state read', () => {
      supervisor({ env: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`OPTION_${i}`, 'a'.repeat(360)])) })
      const current = check()
      expect(current.display_ok).toBe(true)
      expect(launch('approve', String(current.fingerprint)).status).toBe(0)
      expect(statSync(approved()).size).toBeGreaterThan(4096)
      expect(launch('state').stdout.trim()).toBe('approved')
      expect(check().approved).toBe(true)
    })

    // skip: needs python3, which launch.py is run with
    it.skipIf(!py)('the largest launch the window can show is an approval its readers take', () => {
      // 13 values of 390 characters: close to the 6000-character display limit, and the file is well past 4 KB
      supervisor({
        env: Object.fromEntries(
          Array.from({ length: 13 }, (_, i) => [`K${String(i).padStart(2, '0')}`, 'e'.repeat(390)]),
        ),
      })
      const current = check()
      expect(current.display_ok).toBe(true)
      expect(launch('approve', String(current.fingerprint)).status).toBe(0)
      expect(statSync(approved()).size).toBeLessThanOrEqual(approvedMax())
      expect(launch('state').stdout.trim()).toBe('approved')
    })

    // skip: needs python3, which launch.py is run with
    it.skipIf(!py)(
      'the limit leaves room for everything the display limit lets through, and the writer checks it',
      () => {
        const probe = [
          'import importlib.util, json, os, sys',
          "spec = importlib.util.spec_from_file_location('launch', sys.argv[1])",
          'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
          "print(json.dumps({'max': m.APPROVED_MAX, 'show': m.SHOW_MAX}))",
          "try:\n    m.write_approved('a' * 64, {}, {'folder': 'x' * (m.APPROVED_MAX + 1)})\nexcept SystemExit:\n    print('refused')",
        ].join('\n')
        const r = spawnSync('python3', ['-I', '-c', probe, LAUNCH], { env: env(), encoding: 'utf8' })
        const [limits, verdict] = r.stdout.trim().split('\n')
        expect(r.status, r.stderr).toBe(0)
        expect(JSON.parse(limits as string).max).toBeGreaterThanOrEqual(JSON.parse(limits as string).show + 1024)
        expect(verdict).toBe('refused')
        // too big to read back: never written, so never reported as approved
        expect(existsSync(approved())).toBe(false)
      },
    )

    // #832: the tray's status and the approve verb share one rule for what the owner can be asked to approve
    // skip: needs python3, which launch.py is run with
    it.skipIf(!py)('launch state distinguishes an undisplayable change from a pending approval', () => {
      supervisor({ args: ['x'.repeat(401)] })
      const current = check()
      expect(current.display_ok).toBe(false)
      expect(launch('approve', String(current.fingerprint)).status).toBe(1)
      expect(launch('state').stdout.trim()).toBe('unapprovable')
    })

    // skip: needs python3, which launch.py is run with
    it.skipIf(!py)('state says pending exactly when check offers the change and approve takes it', () => {
      const cases: [string, Record<string, unknown>][] = [
        ['a plain change', { args: ['--other'] }],
        ['a hidden character', { args: ['a‮b'] }],
        ['one value over the limit', { env: { LONG: 'y'.repeat(401) } }],
        [
          'a whole too long to show',
          { env: Object.fromEntries(Array.from({ length: 20 }, (_, i) => ['K' + i, 'v'.repeat(390)])) },
        ],
      ]
      for (const [name, o] of cases) {
        rmSync(approved(), { force: true })
        supervisor(o)
        const current = check()
        const state = launch('state').stdout.trim()
        const approve = launch('approve', String(current.fingerprint))
        expect(state, name).toBe(current.display_ok ? 'pending' : 'unapprovable')
        expect(approve.status, name).toBe(current.display_ok ? 0 : 1)
      }
    })

    it.skipIf(!py)(
      'an approval that is a link, empty, not JSON, not an object, too large or group-writable counts as none',
      () => {
        const etc = join(t, 'etc-talos')
        mkdirSync(etc, { mode: 0o755 })
        const states: [string, () => void][] = [
          ['a link', () => symlinkSync(join(t, 'app', 'supervisor.json'), approved())],
          ['empty', () => writeFileSync(approved(), '', { mode: 0o644 })],
          ['not JSON', () => writeFileSync(approved(), 'nope', { mode: 0o644 })],
          ['not an object', () => writeFileSync(approved(), '[1]', { mode: 0o644 })],
          ['over the limit', () => writeFileSync(approved(), `{"v":1,"x":"${'a'.repeat(9000)}"}`, { mode: 0o644 })],
          [
            'group-writable',
            () => {
              launch('approve', check().fingerprint as string)
              chmodSync(approved(), 0o664)
            },
          ],
        ]
        for (const [name, make] of states) {
          rmSync(approved(), { force: true })
          make()
          const r = launch('check')
          expect(r.status, name).toBe(0)
          expect(JSON.parse(r.stdout).approved, name).toBe(false)
          expect(r.stderr, name).not.toContain('Traceback')
        }
      },
    )

    it.skipIf(!py)('a FIFO at supervisor.json is no answer, not a hang; a group-writable /etc/talos is refused', () => {
      rmSync(join(t, 'app', 'supervisor.json'))
      spawnSync('mkfifo', [join(t, 'app', 'supervisor.json')])
      const at = Date.now()
      const r = launch('check')
      expect(Date.now() - at).toBeLessThan(5000)
      expect(r.status).toBe(1)
      expect(r.stderr).not.toContain('Traceback')
      rmSync(join(t, 'app', 'supervisor.json'))
      supervisor()
      const fp = check().fingerprint as string
      mkdirSync(join(t, 'etc-talos'), { mode: 0o775 })
      chmodSync(join(t, 'etc-talos'), 0o775)
      const w = launch('approve', fp)
      expect(w.status).toBe(1)
      expect(w.stderr).toContain('not a root-owned folder')
    })

    it.skipIf(!py)(
      'relay-set normalises as TalosWin.ps1 does: trailing slashes go, scheme and host lowercased (R7-3)',
      () => {
        const stored = (url: string) => {
          const r = launch('relay-set', url)
          return r.status === 0
            ? JSON.parse(readFileSync(join(t, 'etc-talos', 'relay'), 'utf8')).url
            : `refused ${r.status}`
        }
        expect(stored('https://relay.example.com/')).toBe('https://relay.example.com')
        expect(stored('HTTPS://Relay.Example.COM//')).toBe('https://relay.example.com')
        expect(stored('https://Relay.example.com/V1/Path/')).toBe('https://relay.example.com/V1/Path')
        expect(stored('https://u:p@example.com')).toBe('refused 1')
        expect(stored('https://relay')).toBe('refused 1')
      },
    )

    it.skipIf(!py)('relay-key keeps the first key it saw, and says `changed` when bridge.key no longer has it', () => {
      const key = (pub: string) => writeFileSync(join(t, 'app', 'bridge.key'), JSON.stringify({ v: 1, public: pub }))
      key('A'.repeat(43))
      expect(launch('relay-key').stdout).toBe(`BRIDGE_PUBKEY=${'A'.repeat(43)}\n`)
      key('Z'.repeat(43))
      expect(launch('relay-key').stdout).toBe(`BRIDGE_PUBKEY=${'A'.repeat(43)}\nchanged\n`)
      rmSync(join(t, 'app', 'bridge.key'))
      expect(launch('relay-key').stdout).toBe(`BRIDGE_PUBKEY=${'A'.repeat(43)}\nchanged\n`)
      expect(JSON.parse(readFileSync(join(t, 'etc-talos', 'relay-pubkey'), 'utf8')).public).toBe('A'.repeat(43))
    })
  })

  it("outside a test root, check and approve run only as root, and read talos's files as talos", () => {
    const src = readFileSync(LAUNCH, 'utf8')
    expect(src).toContain('if os.getuid() != 0 and not TEST_ROOT:')
    expect(src).toContain('"runuser", "-u", USER, "--", "sh", "-c"')
    expect(src).not.toMatch(/open\([^)]*supervisor/)
    if (py && process.getuid?.() !== 0) {
      const r = spawnSync('python3', ['-I', LAUNCH, 'check'], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '' },
      })
      expect(r.stderr).toContain('runs as root')
    }
  })
})

describe("signin.py's failure ids, the only part of a sign-in failure the tray logs (Pantheon, 2026-11-18)", () => {
  it('every failure names an id from WHY, and the tray knows exactly the same ids', () => {
    const py = readFileSync(join(ROOT, 'apps', 'windows', 'distro', 'signin.py'), 'utf8')
    const why = /^WHY = \{([^}]*)\}/m.exec(py)?.[1]
    const ids = [...(why ?? '').matchAll(/"([a-z_]+)"/g)].map((m) => m[1]).sort()
    expect(ids.length).toBe(12)
    // every fail( call starts with a quoted id from the set, or spreads one from KNOWN_FAILURES and OTHER_FAILURE
    const calls = [...py.matchAll(/\bfail\((\*?)("([a-z_]+)"|next)/g)]
    expect(calls.length).toBeGreaterThan(8)
    for (const c of calls) if (c[3]) expect(ids, c[0]).toContain(c[3])
    for (const m of py.matchAll(/^\s+"([a-z_]+)", "[A-Z]/gm)) expect(ids).toContain(m[1])
    expect(ids).toContain(/^OTHER_FAILURE = \("([a-z_]+)"/m.exec(py)?.[1])
    // every fail( call is one of the three checked forms; a call like fail(var, ...) is not (Opus review, 2026-11-18)
    const all = [...py.matchAll(/(?<!def )\bfail\((?=(.{0,140}))/g)].map((m) => `fail(${m[1]}`)
    const NEXT = 'fail(*next(((why, words) for pat, why, words in KNOWN_FAILURES if pat.search(value)), OTHER_FAILURE))'
    for (const c of all) {
      const ok =
        /^fail\("[a-z_]+",/.test(c) || c.startsWith(NEXT) || c.startsWith('fail(OTHER_FAILURE[0], OTHER_FAILURE[1])')
      expect(ok, c).toBe(true)
    }
    // every id in WHY is used by some failure path: a fail("<id>") literal, a KNOWN_FAILURES entry or OTHER_FAILURE
    const used = new Set<string>([
      ...calls.flatMap((c) => (c[3] ? [c[3]] : [])),
      ...[...py.matchAll(/^\s+"([a-z_]+)", "[A-Z]/gm)].map((m) => m[1]),
      /^OTHER_FAILURE = \("([a-z_]+)"/m.exec(py)?.[1] ?? '',
    ])
    for (const id of ids) expect(used.has(id), `${id} is in WHY but no failure path uses it`).toBe(true)
    const ps = readFileSync(join(ROOT, 'apps', 'windows', 'TalosWin.ps1'), 'utf8')
    const list = /\$script:TalosSignInWhy = @\(([^)]*)\)/.exec(ps)?.[1] ?? ''
    expect([...list.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort()).toEqual(ids)
  })

  it("pair.py's error codes, the only part of a pairing error the tray logs, equal the tray's list (Pantheon, 2026-11-18)", () => {
    const py = readFileSync(join(ROOT, 'apps', 'windows', 'distro', 'pair.py'), 'utf8')
    const set = /^ERROR_CODES = \{([^}]*)\}/m.exec(py)?.[1] ?? ''
    const own = [...py.matchAll(/\{"event": "error", "code": "([^"]+)"\}/g)].map((m) => m[1])
    const codes = [...new Set([...[...set.matchAll(/"([^"]+)"/g)].map((m) => m[1]), ...own])].sort()
    expect(codes.length).toBe(9)
    const ps = readFileSync(join(ROOT, 'apps', 'windows', 'TalosWin.ps1'), 'utf8')
    const list = /\$script:TalosPairErrorCodes = @\(([^)]*)\)/.exec(ps)?.[1] ?? ''
    expect([...list.matchAll(/'([^']+)'/g)].map((m) => m[1]).sort()).toEqual(codes)
  })

  it('an unexpected exception in main() ends as the fixed "other" failure, not a bare traceback', () => {
    const py = readFileSync(join(ROOT, 'apps', 'windows', 'distro', 'signin.py'), 'utf8')
    expect(py.slice(py.indexOf('if __name__ == "__main__":'))).toMatch(/run\(\)/)
    const block = py.slice(py.indexOf('def run():'))
    expect(block).toMatch(/except Exception:/)
    expect(block).toMatch(/fail\(OTHER_FAILURE\[0\], OTHER_FAILURE\[1\]\)/)
    expect(block).not.toMatch(/except\s*:|BaseException/)
  })
})

describe('signin.py, run for real against a stand-in claude (Fable R1-2, R1-8 on f3575ba1)', () => {
  it('accepts a valid sign-in code containing the letters expired', () => {
    const attempt = (code: string) => {
      const home = mkdtempSync(join(root, 'signin-'))
      const cli = fake(home, 'split')
      const r = spawnSync('python3', ['-I', SIGNIN], {
        input: code + '\n',
        encoding: 'utf8',
        env: { ...process.env, TALOS_SIGNIN_HOME: home, TALOS_SIGNIN_USER: me, TALOS_SIGNIN_CLAUDE: cli },
      })
      return r.stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .at(-1)
    }
    expect(attempt('goodcode#state123')).toEqual({ event: 'signed_in' })
    expect(attempt('goodcode#expired123')).toEqual({ event: 'signed_in' })
  })

  const SIGNIN = join(ROOT, 'apps', 'windows', 'distro', 'signin.py')
  const py = spawnSync('python3', ['-c', 'import pty'], { encoding: 'utf8' }).status === 0
  const me = spawnSync('id', ['-un'], { encoding: 'utf8' }).stdout.trim()

  it('an exited sign-in helper never asks the tray for a code (#836)', () => {
    const home = mkdtempSync(join(root, 'signin-'))
    const cli = join(home, 'claude')
    writeFileSync(cli, '#!/bin/sh\necho https://claude.ai/oauth/authorize\nexit 1\n', { mode: 0o755 })
    const r = spawnSync('python3', ['-I', SIGNIN], {
      input: '',
      encoding: 'utf8',
      env: { ...process.env, TALOS_SIGNIN_CLAUDE: cli, TALOS_SIGNIN_HOME: home, TALOS_SIGNIN_USER: me },
    })
    const lines = r.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(lines.map((l) => l.event)).toEqual(['url', 'error'])
    expect(lines[1].why).toBe('other')
    expect(lines[1].message).toContain('exit code 1')
    expect(r.status).toBe(1)
  })

  const URL = 'https://claude.ai/oauth/authorize?code=true&client_id=abc&response_type=code&state=xyz'
  const TOKEN = `sk-ant-oat01-${'A1b2_C3d4-'.repeat(9)}xyz`
  // a stand-in for `claude setup-token` that writes in pieces, with pauses, as a pty read can see it: $1 how it ends
  const fake = (home: string, ending: string) => {
    const f = join(home, 'fake-claude')
    const half = (s: string) => [s.slice(0, Math.floor(s.length / 2)), s.slice(Math.floor(s.length / 2))]
    const [u1, u2] = half(URL)
    const [t1, t2] = half(TOKEN)
    const endings: Record<string, string> = {
      split: `printf '%s' '${t1}'; sleep 0.6; printf '%s\\r\\n\\r\\nStore this token securely.\\r\\n' '${t2}'; sleep 5`,
      eof: `printf 'Your OAuth token:\\r\\n%s' '${TOKEN}'; exit 0`,
      cut: `printf 'Your OAuth token:\\r\\n%s' '${t1}'; exit 0`,
      bad: `printf '\\r\\nOAuth error: Invalid code. Press Enter to retry. ${t1}\\r\\n'; sleep 5`,
      other: `printf '\\r\\nSomething failed at the server: tell nobody\\r\\n'; sleep 5`,
      // Claude Code 2.1.322's own words (seen on the Windows test PC, 2026-11-16): the error line has NO newline after it,
      // and Claude Code then waits for Enter. The sleep is longer than the test's own limit: it must be read without an end.
      rejected: `printf '\\r\\nOAuth error: That code wasn%st accepted. It may be incomplete, expired, already used, or from an earlier sign-in attempt. Sign in again to get a new code.Press Enter to retry. ' "'"; sleep 60`,
      offline: `printf '\\r\\nOAuth error: getaddrinfo EAI_AGAIN platform.claude.comPress Enter to retry. '; sleep 60`,
      // nothing at all after the code: the one case that is still "did not finish", and it says which step it waited on
      silent: `sleep 60`,
    }
    writeFileSync(
      f,
      `#!/bin/sh\nprintf "Browser didn't open? Use the url below\\r\\n\\r\\n%s" '${u1}'\nsleep 0.6\nprintf '%s\\r\\n\\r\\nPaste code here if prompted > ' '${u2}'\nread -r code\n${endings[ending]}\n`,
      { mode: 0o755 },
    )
    return f
  }
  // wrap: python source that runs in place of signin.py, given its path as argv[1] (null: run signin.py itself)
  const drive = (ending: string, extra: Record<string, string> = {}, wrap: string | null = null) =>
    new Promise<{
      events: { event: string; url?: string; message?: string }[]
      raw: string
      home: string
      code: number | null
      err: string
    }>((res) => {
      const home = mkdtempSync(join(tmpdir(), 'talos-signin-'))
      const argv = ['-I', SIGNIN]
      if (wrap !== null) {
        const w = join(home, 'wrap.py')
        writeFileSync(w, wrap)
        argv.splice(1, 0, w)
      }
      const p = spawn('python3', argv, {
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          TALOS_SIGNIN_USER: me,
          TALOS_SIGNIN_HOME: home,
          TALOS_SIGNIN_CLAUDE: fake(home, ending),
          ...extra,
        },
      })
      let raw = ''
      let err = ''
      p.stderr.on('data', (b: Buffer) => {
        err += b.toString()
      })
      p.stdout.on('data', (b: Buffer) => {
        raw += b.toString()
        if (raw.includes('"event":"code"') && !raw.includes('#sent')) {
          raw += '#sent'
          p.stdin.write('goodcode#state123\n')
        }
      })
      p.on('close', (code) => {
        raw = raw.replace('#sent', '')
        const events = raw
          .split('\n')
          .filter((l) => l.startsWith('{'))
          .map((l) => JSON.parse(l))
        res({ events, raw, home, code, err })
      })
    })
  const token = (home: string) => join(home, '.config', 'talos', 'app', 'claude-oauth-token')

  it.skipIf(!py)(
    'once signed_in is said, a cleanup that raises changes nothing: no second event, exit 0 (Opus review, 2026-11-18)',
    async () => {
      // loads signin.py as a module, makes end_child raise an OSError, then runs what __main__ runs
      const wrap = [
        'import importlib.util, sys',
        'spec = importlib.util.spec_from_file_location("signin_under_test", sys.argv[1])',
        'm = importlib.util.module_from_spec(spec)',
        'spec.loader.exec_module(m)',
        'said = []',
        'real_say, real_end = m.say, m.end_child',
        'def say(event, **kw):',
        '    said.append(event)',
        '    real_say(event, **kw)',
        'def boom(pid):',
        '    real_end(pid)',
        '    if "signed_in" in said:',
        '        raise OSError("cleanup broke")',
        'm.say, m.end_child = say, boom',
        'm.run()',
        '',
      ].join('\n')
      const r = await drive('split', {}, wrap)
      expect(r.events.map((e) => e.event)).toEqual(['url', 'code', 'signed_in'])
      expect(r.code).toBe(0)
      // nothing follows the signed_in line on stdout; the cleanup failure went to stderr
      expect(r.raw.trim().endsWith('{"event":"signed_in"}')).toBe(true)
      expect(r.err).toContain('OSError: cleanup broke')
      expect(readFileSync(token(r.home), 'utf8')).toBe(`${TOKEN}\n`)
    },
    20000,
  )

  it.skipIf(!py)(
    'a link and a token each split across reads are taken whole, and only once something ends them',
    async () => {
      const r = await drive('split')
      expect(r.events.map((e) => e.event)).toEqual(['url', 'code', 'signed_in'])
      expect(r.events[0]?.url).toBe(URL)
      expect(readFileSync(token(r.home), 'utf8')).toBe(`${TOKEN}\n`)
      expect(statSync(token(r.home)).mode & 0o777).toBe(0o600)
      expect(r.raw).not.toContain('sk-ant')
    },
    20000,
  )

  it.skipIf(!py)(
    "a token Claude Code's output ends right after counts: its end ends the token",
    async () => {
      const r = await drive('eof')
      expect(r.events.at(-1)?.event).toBe('signed_in')
      expect(readFileSync(token(r.home), 'utf8')).toBe(`${TOKEN}\n`)
    },
    20000,
  )

  it.skipIf(!py)(
    'a token cut short is never stored, and never called signed in',
    async () => {
      const r = await drive('cut')
      expect(r.events.at(-1)?.event).toBe('error')
      expect(existsSync(token(r.home))).toBe(false)
      expect(r.raw).not.toContain('sk-ant')
    },
    20000,
  )

  it.skipIf(!py)(
    "failures are fixed plain sentences: none of Claude Code's own text, and no token, is passed on",
    async () => {
      const bad = await drive('bad')
      expect(bad.events.at(-1)).toEqual({
        event: 'error',
        why: 'not_accepted',
        message: expect.stringContaining('did not accept that code'),
      })
      expect(bad.raw).not.toContain('OAuth error')
      expect(bad.raw).not.toContain('sk-ant')
      const other = await drive('other')
      expect(other.events.at(-1)?.message).toBe('Claude Code could not sign you in. Try again in a minute.')
      expect(other.events.at(-1)?.why).toBe('other')
      expect(other.raw).not.toContain('tell nobody')
    },
    30000,
  )

  // The owner's first try on the Windows test PC (2026-11-16, 05:07): the code went in, and 90 s later the tray said only
  // "Claude Code did not finish signing in". Claude Code had answered at once, but its error line never ends with a newline
  // (it waits for Enter), and only whole lines were read.
  it.skipIf(!py)(
    'a code Claude does not accept is said at once, in fixed words, though the line never ends',
    async () => {
      const t0 = Date.now()
      const r = await drive('rejected')
      expect(Date.now() - t0).toBeLessThan(15000)
      expect(r.events.at(-1)).toEqual({
        event: 'error',
        why: 'not_accepted',
        message: expect.stringContaining('did not accept that code'),
      })
      // "expired" is in Claude Code's sentence too, as one guess of several: it is not taken as the answer
      expect(r.events.at(-1)?.message).not.toContain('had expired')
      expect(r.raw).not.toContain('OAuth error')
    },
    20000,
  )

  it.skipIf(!py)(
    'a sign-in that could not reach Claude says so, at once',
    async () => {
      const t0 = Date.now()
      const r = await drive('offline')
      expect(Date.now() - t0).toBeLessThan(15000)
      const m = r.events.at(-1)?.message ?? ''
      expect(r.events.at(-1)?.event).toBe('error')
      expect(m).toContain('could not reach Claude')
      expect(r.raw).not.toContain('EAI_AGAIN')
      expect(r.raw).not.toContain('platform.claude.com')
    },
    20000,
  )

  it.skipIf(!py)(
    'the name look-ups while she signs in end with the sign-in, and never hold its output open (both endings)',
    async () => {
      for (const ending of ['split', 'rejected']) {
        const t0 = Date.now()
        // 'close' fires only once every holder of signin.py's stdout has let go: a look-up child that kept it would hang here
        const r = await drive(ending, { TALOS_SIGNIN_WARM_HOSTS: 'localhost' })
        expect(Date.now() - t0).toBeLessThan(15000)
        expect(r.events.at(-1)?.event).toBe(ending === 'split' ? 'signed_in' : 'error')
      }
    },
    40000,
  )

  it.skipIf(!py)(
    'no answer at all after the code says what it waited for, and how long',
    async () => {
      const r = await drive('silent', { TALOS_SIGNIN_RESULT_WAIT: '2' })
      const m = r.events.at(-1)?.message ?? ''
      expect(r.events.at(-1)?.event).toBe('error')
      expect(m).toContain('no answer from Claude')
      expect(m).toContain('2 seconds')
    },
    20000,
  )
})
describe.skipIf(linuxOnly)('restart and restore, root verbs for the tray: fixed words only (Linux)', () => {
  it('reports a restore error when the saved folder name contains already matches', () => {
    proc()
    const folder = '/home/talos/already matches'
    const env = stubs()
    const r = runWith(
      env(
        [
          'restore-last-good: saved versions, newest first:',
          '  1. 2026-12-01  CLAUDE.md',
          '     from ' + folder,
          'talos-app: version 1 was saved from ' + folder + ', not /home/talos/talos-agent. Nothing was written.',
        ].join('\n'),
        1,
      ),
      'restore',
    )
    expect({ status: r.code, word: r.out.trim() }).toEqual({ status: 1, word: 'failed' })
  })

  // stand-ins: id (talos is 1000), getent (talos's home), runuser (prints $FAKE_OUT, exits $FAKE_RC, and writes down what it
  // ran), and systemctl/loginctl for the user manager (written down too)
  const stubs = () => {
    writeFileSync(
      join(bin, 'id'),
      '#!/bin/sh\n[ "$1 $2" = "-u talos" ] && { echo 1000; exit 0; }\nexec /usr/bin/id "$@"\n',
      { mode: 0o755 },
    )
    writeFileSync(join(bin, 'getent'), '#!/bin/sh\necho "talos:x:1000:1000::/home/talos:/bin/bash"\n', { mode: 0o755 })
    // runuser by what it runs: `supervise stop` exits $FAKE_STOP_RC, Main's state file reads $FAKE_MAIN_STATE (stopped by
    // default), tmux and rm succeed; anything else (restore-last-good, the supervisor's restart) prints $FAKE_OUT, exits $FAKE_RC
    writeFileSync(
      join(bin, 'runuser'),
      [
        '#!/bin/sh',
        'echo "runuser $*" >> "$TALOS_WSL_ROOT/.ran"',
        'case "$*" in',
        '*"supervise stop"*) exit "${FAKE_STOP_RC:-0}" ;;',
        '*main-state*) printf "%s\\n" "${FAKE_MAIN_STATE-main=stopped}"; exit 0 ;;',
        '*has-session*) exit "${FAKE_SESSION_RC:-0}" ;;',
        '*list-sessions*) printf "agent\\nt-abc\\nt-def\\nother\\n"; exit 0 ;;',
        '*" tmux "* | *" rm -f "*) exit 0 ;;',
        'esac',
        'printf "%s" "$FAKE_OUT"',
        'exit "${FAKE_RC:-0}"',
        '',
      ].join('\n'),
      { mode: 0o755 },
    )
    writeFileSync(join(bin, 'fake-systemctl'), '#!/bin/sh\necho "systemctl $*" >> "$TALOS_WSL_ROOT/.ran"\n', {
      mode: 0o755,
    })
    // root's own launch state (launch.py state): $FAKE_LAUNCH, approved unless a test says otherwise
    // approved-folder: $FAKE_FOLDER, or nothing (exit 1) without one
    writeFileSync(
      join(bin, 'fake-launch.py'),
      'import os, sys\nif sys.argv[1:2] == ["approved-folder"]:\n    f = os.environ.get("FAKE_FOLDER")\n' +
        '    print(f) if f else sys.exit(1)\nelse:\n    print(os.environ.get("FAKE_LAUNCH", "approved"))\n',
    )
    return (out = '', rc = 0, launch = 'approved') => ({
      PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      FAKE_OUT: out,
      FAKE_RC: String(rc),
      FAKE_LAUNCH: launch,
      TALOS_WSL_SYSTEMCTL: join(bin, 'fake-systemctl'),
      TALOS_WSL_LAUNCH: join(bin, 'fake-launch.py'),
    })
  }
  const ran = () => (existsSync(join(root, '.ran')) ? readFileSync(join(root, '.ran'), 'utf8') : '')
  const proc = (o: { interop?: boolean } = {}) => {
    mkdirSync(join(root, 'proc', 'sys', 'fs', 'binfmt_misc'), { recursive: true })
    writeFileSync(join(root, 'etc', 'wsl.conf'), o.interop ? '[boot]\nsystemd=true\n' : '[interop]\nenabled=false\n')
    writeFileSync(join(root, 'proc', 'mounts'), '/dev/sdc / ext4 rw 0 0\ntalos-private /mnt/wsl tmpfs rw 0 0\n')
    mkdirSync(join(root, 'mnt', 'wsl'), { recursive: true })
  }

  it('restart starts the user manager, restarts the supervisor as talos, and says one word', () => {
    proc()
    const env = stubs()
    const r = runWith(env(), 'restart')
    expect(r.out).toBe('restarted\n')
    expect(ran()).toContain(`systemctl start user${'@'}1000.service`)
    expect(ran()).toContain('systemctl --user restart talos-supervisor.service')
    expect(runWith(env('', 1), 'restart').out).toBe('failed\n')
  })

  // WINPROTO-2 (GPT Sol's review, confirmed at 2aea624d): the unit is KillMode=process and a quitting supervisor detaches
  // Main, so a bare restart re-adopted the same Claude session; and the owner's stop flag kept a new Main from starting.
  const lines = () => ran().trim().split('\n')
  const at = (needle: string) => lines().findIndex((l) => l.includes(needle))
  it('restart stops Main through the supervisor first, waits for it, clears the owner’s stop, then restarts the supervisor', () => {
    proc()
    const env = stubs()
    expect(runWith(env(), 'restart').out).toBe('restarted\n')
    const stop = at('talos-app supervise stop')
    expect(stop, ran()).toBeGreaterThanOrEqual(0)
    // as talos, in a clean environment, like restore's talos-app
    expect(lines()[stop]).toMatch(/^runuser -u talos -- env -i HOME=\/home\/talos USER=talos /)
    expect(at('run/main-state')).toBeGreaterThan(stop)
    expect(at('rm -f /home/talos/.config/talos/app/supervisor-stopped')).toBeGreaterThan(stop)
    expect(at('systemctl --user restart talos-supervisor.service')).toBeGreaterThan(
      at('rm -f /home/talos/.config/talos/app/supervisor-stopped'),
    )
    // and its session is killed after the wait whatever main-state says (talos could fake stopped: Opus review on eb96ae42)
    expect(at('tmux -L talos kill-session -t agent')).toBeGreaterThan(stop)
  })

  it('a supervisor that is not there or does not take the stop: Main’s tmux session is killed, then the restart', () => {
    proc()
    const env = stubs()
    expect(runWith({ ...env(), FAKE_STOP_RC: '1', FAKE_MAIN_STATE: 'main=running' }, 'restart').out).toBe('restarted\n')
    const kill = at('tmux -L talos kill-session -t agent')
    expect(kill, ran()).toBeGreaterThan(at('talos-app supervise stop'))
    expect(at('systemctl --user restart talos-supervisor.service')).toBeGreaterThan(kill)
  })

  it('a stop taken but Main never reaching stopped (a hung Main, a stuck supervisor): killed after the wait, then the restart', () => {
    proc()
    const env = stubs()
    const t0 = Date.now()
    const r = runWith({ ...env(), FAKE_MAIN_STATE: 'main=running', TALOS_WSL_STOP_WAIT: '2' }, 'restart')
    expect(r.out).toBe('restarted\n')
    expect(Date.now() - t0).toBeLessThan(10000)
    // it looked more than once before giving up
    expect(lines().filter((l) => l.includes('run/main-state')).length).toBeGreaterThan(1)
    expect(at('tmux -L talos kill-session -t agent')).toBeGreaterThan(at('talos-app supervise stop'))
  })

  it('a Main on the SDK has no tmux session: its state still running is not "gone", so the stop waits for its own stopped', () => {
    proc()
    const env = stubs()
    // no session (and maybe no tmux at all) while the state says running: the wait runs its bounded course, then the restart goes on
    const r = runWith(
      { ...env(), FAKE_MAIN_STATE: 'main=running', FAKE_SESSION_RC: '1', TALOS_WSL_STOP_WAIT: '2' },
      'restart',
    )
    expect(r.out).toBe('restarted\n')
    expect(lines().filter((l) => l.includes('run/main-state')).length).toBeGreaterThan(1)
    // main=no_bridge is Main up too (no tmux session for an SDK Main): not "gone" either, the wait runs its course
    rmSync(join(root, '.ran'))
    const nb = runWith(
      { ...env(), FAKE_MAIN_STATE: 'main=no_bridge', FAKE_SESSION_RC: '1', TALOS_WSL_STOP_WAIT: '2' },
      'restart',
    )
    expect(nb.out).toBe('restarted\n')
    expect(lines().filter((l) => l.includes('run/main-state')).length).toBeGreaterThan(1)
    // and once the SDK Main says stopped there is no wait at all
    rmSync(join(root, '.ran'))
    expect(runWith({ ...env(), FAKE_SESSION_RC: '1' }, 'restart').out).toBe('restarted\n')
    expect(lines().filter((l) => l.includes('run/main-state')).length).toBe(1)
  })

  it('a Main stopped at the sign-in screen (its state stays signin): its session gone counts, with no wait', () => {
    proc()
    const env = stubs()
    const t0 = Date.now()
    const r = runWith({ ...env(), FAKE_MAIN_STATE: 'main=signin', FAKE_SESSION_RC: '1' }, 'restart')
    expect(r.out).toBe('restarted\n')
    expect(Date.now() - t0).toBeLessThan(5000)
  })

  it('restore works on the approved launch’s agent folder, the install’s own when the approval names none (WINPROTO-4)', () => {
    proc()
    const env = stubs()
    const out = 'restore-last-good: restored 2 files from version 1'
    expect(runWith({ ...env(out), FAKE_FOLDER: '/home/talos/Agents/My Agent' }, 'restore').out).toBe(
      'restored\nrestarted\n',
    )
    expect(ran()).toContain('restore-last-good --yes --newest-start --agent-dir /home/talos/Agents/My Agent')
    rmSync(join(root, '.ran'))
    expect(runWith(env(out), 'restore').out).toBe('restored\nrestarted\n')
    expect(ran()).toContain('--agent-dir /home/talos/talos-agent')
  })

  // WINPROTO-7: running sessions keep the token they started with; the file going alone signed nothing out
  // the order (Opus review on 9c5aed05): the token first, then the supervisor stops (nothing woken or adopted meanwhile), then
  // every Main and thread session; the owner's own stop flag is left alone (a sign-out is not a start)
  it('sign out: the token goes first, the supervisor stops, every Main and thread session is killed, then the supervisor starts', () => {
    proc()
    const env = stubs()
    expect(runWith(env(), 'signout').out).toBe('signed out\n')
    const rm = at('rm -f /home/talos/.config/talos/app/claude-oauth-token')
    const stop = at('systemctl --user stop talos-supervisor.service')
    const kills = ['agent', 't-abc', 't-def'].map((s) => at(`tmux -L talos kill-session -t =${s}`))
    expect(rm, ran()).toBe(0)
    expect(stop).toBeGreaterThan(rm)
    for (const k of kills) expect(k, ran()).toBeGreaterThan(stop)
    expect(at('kill-session -t =other')).toBe(-1)
    expect(at('systemctl --user start talos-supervisor.service')).toBeGreaterThan(Math.max(...kills))
    expect(at('supervisor-stopped')).toBe(-1)
  })

  it('sign out with a launch the owner has not approved: the token goes and everything stops, but nothing starts', () => {
    proc()
    const env = stubs()
    expect(runWith(env('', 0, 'pending'), 'signout').out).toBe('signed out\n')
    expect(at('rm -f /home/talos/.config/talos/app/claude-oauth-token')).toBe(0)
    expect(at('kill-session -t =t-abc')).toBeGreaterThan(0)
    expect(at('systemctl --user start')).toBe(-1)
  })

  it('restore stops Main for real too, so the restored settings reach a new Main', () => {
    proc()
    const env = stubs()
    const r = runWith(env('restore-last-good: restored 2 files from version 1'), 'restore')
    expect(r.out).toBe('restored\nrestarted\n')
    expect(at('talos-app supervise stop')).toBeGreaterThan(at('restore-last-good'))
    expect(at('systemctl --user restart talos-supervisor.service')).toBeGreaterThan(at('talos-app supervise stop'))
  })

  it('restore maps talos-app restore-last-good to fixed words, restarting only after a restore', () => {
    proc()
    const env = stubs()
    let r = runWith(
      env('restore-last-good: will put back version 1\nrestore-last-good: restored 2 files from version 1'),
      'restore',
    )
    expect(r.out).toBe('restored\nrestarted\n')
    expect(ran()).toContain('restore-last-good --yes --newest-start --agent-dir /home/talos/talos-agent')
    r = runWith(
      env('restore-last-good: the agent folder already matches the saved versions. Nothing to do.'),
      'restore',
    )
    expect(r.out).toBe('nothing-to-do\n')
    // talos-app's own words: last-good.ts throws the message and the CLI prints it as "talos-app: <message>"
    const src = readFileSync(join(ROOT, 'apps', 'bridge', 'src', 'last-good.ts'), 'utf8')
    const msg = /new Error\(`(nothing saved yet in )\$\{dir\}(\.[^`]*)`\)/.exec(src)
    expect(msg, 'last-good.ts still throws "nothing saved yet in"').not.toBeNull()
    expect(src).toMatch(/io\.err\(`talos-app: \$\{\(e as Error\)\.message\}`\)/)
    r = runWith(env(`talos-app: ${msg?.[1]}/x${msg?.[2]}`, 1), 'restore')
    expect(r.out).toBe('nothing-saved\n')
    r = runWith(env('anything else\n{"event":"pinned"}', 1), 'restore')
    expect(r.out).toBe('failed\n')
  })

  it("nothing of talos's output reaches Windows, whatever it prints", () => {
    proc()
    const env = stubs()
    const forged = `restore-last-good: restored x\n{"fingerprint":"${'f'.repeat(64)}","approved":true}\nrestarted\nok`
    const r = runWith(env(forged), 'restore')
    expect(
      r.out
        .split('\n')
        .filter(Boolean)
        .every((l) => ['restored', 'restarted', 'failed'].includes(l)),
    ).toBe(true)
    expect(r.out).not.toContain('fingerprint')
  })

  it('both refuse, and touch nothing, unless root says the launch is approved (Fable R7-1 on 9612c7d7)', () => {
    proc()
    const env = stubs()
    for (const state of ['pending', 'unapprovable', 'none', '', 'Approved'])
      for (const verb of ['restart', 'restore'])
        expect(runWith(env('', 0, state), verb).out, `${verb} ${state}`).toBe('not-approved\n')
    expect(ran()).toBe('')
  })

  it('restore runs talos-app with a clean environment, under one time limit for the whole pipeline (R7-2, R7-4)', () => {
    const sh = readFileSync(SCRIPT, 'utf8')
    expect(sh).toMatch(/out="\$\(timeout -k 5 95 sh -c 'runuser -u "\$1" -- env -i HOME="\$2" /)
    expect(sh).toMatch(/\| head -c 65536' sh "\$USER_NAME" "\$home"/)
  })

  it('both refuse while the distro is not cut off from Windows, and touch nothing', () => {
    proc({ interop: true })
    const env = stubs()
    expect(runWith(env(), 'restart').out).toBe('not-isolated\n')
    expect(runWith(env(), 'restore').out).toBe('not-isolated\n')
    expect(ran()).toBe('')
  })
})

describe("install.ps1's distro steps, in order (Fable R6-1 on fb7a8206)", () => {
  const ps = readFileSync(join(ROOT, 'apps', 'windows', 'install.ps1'), 'utf8')
  // which file each root verb runs: it has to be in the distro before the verb is first used
  const runs: Record<string, string> = {
    'relay-set': 'launch.py',
    'launch-approve-install': 'launch.py',
    'relay-key': 'launch.py',
    'launch-check': 'launch.py',
    signin: 'signin.py',
    pair: 'pair.py',
    'protect-add': 'talos-wsl-folders.sh',
  }
  it('every root verb install uses comes after the file that implements it is put in place', () => {
    for (const [verb, file] of Object.entries(runs)) {
      const use = ps.indexOf(`'/opt/talos-wsl/talos-wsl.sh', '${verb}'`)
      if (use < 0) continue
      const put = ps.indexOf(`PutRoot (Join-Path $here 'distro\\${file}')`)
      expect(put, `${verb} needs ${file}`).toBeGreaterThan(0)
      expect(put, `${file} is put in place before ${verb}`).toBeLessThan(use)
    }
    // the helper talos-wsl.sh sources goes in BEFORE it: a Setup stopped between the two leaves the old, whole pair
    expect(ps.indexOf("PutRoot (Join-Path $here 'distro\\talos-wsl-folders.sh')")).toBeGreaterThan(0)
    expect(ps.indexOf("PutRoot (Join-Path $here 'distro\\talos-wsl-folders.sh')")).toBeLessThan(
      ps.indexOf("PutRoot (Join-Path $here 'distro\\talos-wsl.sh')"),
    )
    // talos-wsl.sh itself first of all
    expect(ps.indexOf("PutRoot (Join-Path $here 'distro\\talos-wsl.sh')")).toBeLessThan(
      ps.indexOf("'/opt/talos-wsl/talos-wsl.sh', '"),
    )
  })
  it('a relay-set refusal is never swallowed, and the relay rule is one rule on every side (R6-3)', () => {
    expect(ps).toMatch(/'relay-set', \$RelayUrl\)\r?\n/)
    const win = /\$script:TalosRelayRule = '\^(.+)\\z'/.exec(
      readFileSync(join(ROOT, 'apps', 'windows', 'TalosWin.ps1'), 'utf8'),
    )?.[1]
    for (const py of ['launch.py', 'pair.py']) {
      const src = readFileSync(join(ROOT, 'apps', 'windows', 'distro', py), 'utf8')
      expect(/^RELAY = re\.compile\(r"(.+)"\)$/m.exec(src)?.[1], py).toBe(win)
    }
  })
})

describe('pair.py passes the four words only as PGP list words (the list has "Yucat\u00e1n"), and nothing else', () => {
  it('a confirm with Yucatán is passed on; one with a space, a digit or a control character is not', () => {
    const run = (words: string[]) =>
      spawnSync(
        'python3',
        [
          '-I',
          '-c',
          [
            'import importlib.util, json, sys',
            'spec = importlib.util.spec_from_file_location("pair", sys.argv[1])',
            'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
            'e = {"event": "confirm", "device_name": "iPhone", "words": json.loads(sys.argv[2])}',
            'print(json.dumps(m.checked(e, "https://relay.example.com")))',
          ].join('\n'),
          join(ROOT, 'apps', 'windows', 'distro', 'pair.py'),
          JSON.stringify(words),
        ],
        { encoding: 'utf8' },
      )
    // four PGP list words in their places (Titan's list check replaced the letters-only class)
    const ok = run(['Zulu', 'Yucat\u00e1n', 'aardvark', 'adroitness'])
    expect(ok.status, ok.stderr).toBe(0)
    expect(JSON.parse(ok.stdout).words).toEqual(['Zulu', 'Yucat\u00e1n', 'aardvark', 'adroitness'])
    for (const bad of [
      ['a b', 'c', 'd', 'e'],
      ['a', '1', 'c', 'd'],
      ['aardvark', 'adroitness', 'absurd', 'x\u001b'],
      ['aardvark', 'adroitness', 'absurd', 'd_e'],
      ['aardvark', 'adroitness', 'absurd', 'x\u00b2'], // a superscript digit
      ['aardvark', 'adroitness', 'absurd', '\u2167'], // a Roman numeral
      ['aardvark', 'adroitness', 'absurd', 'a\u3164'], // an invisible letter
      ['aardvark', 'adroitness', 'absurd', 'Yucata\u0301n'], // decomposed
      ['aardvark', 'adroitness', 'absurd', 'a\u200f'], // a direction mark
      ['aardvark', 'adroitness', 'absurd', '\u05d0'], // right-to-left
      ['aardvark', 'adroitness', 'absurd', 'a'.repeat(25)],
      // by position, on every platform (Fable on 84354b1f): membership in the union of both halves is not enough
      ['adroitness', 'aardvark', 'adviser', 'absurd'], // odd and even swapped
      ['aardvark', 'adroitness', 'absurd', 'aardvark'], // an even word in an odd place
      ['Zulu', 'Yucatán', 'aardvark', 'Yucatán'.toLowerCase()], // case
    ]) {
      const r = run(bad)
      expect(r.status, r.stderr).toBe(0)
      expect(JSON.parse(r.stdout), JSON.stringify(bad)).toBeNull()
    }
  })
})

describe('test stand-ins are ignored as root (Pantheon on bbdcdd36, Fable R5-5)', () => {
  it('talos-wsl.sh drops every TALOS_WSL_* name as root before it reads any, and lists each one it reads', () => {
    const sh = readFileSync(SCRIPT, 'utf8')
    const gate = sh.indexOf(
      'if [ "$EUID" -eq 0 ]; then\n  for v in $(compgen -v TALOS_WSL_ || true); do unset "$v"; done\nfi',
    )
    expect(gate).toBeGreaterThan(0)
    const used = [...new Set([...sh.matchAll(/TALOS_WSL_([A-Z_]+)/g)].map((m) => m[1]))].sort()
    const listed = /^# {3}(ROOT, [A-Z_, ]+)\.$/m.exec(sh)?.[1].split(', ').sort()
    expect(listed).toEqual(used)
    // the first read of any of them comes after the gate
    expect(sh.indexOf('${TALOS_WSL_')).toBeGreaterThan(gate)
  })
  it('every root helper honours its test names only when not root', () => {
    const py = (f: string) => readFileSync(join(ROOT, 'apps', 'windows', 'distro', f), 'utf8')
    expect(py('launch.py')).toMatch(
      /^TEST_ROOT = \(os\.environ\.get\("TALOS_LAUNCH_TEST_ROOT"\) if os\.getuid\(\) != 0 else None\)/m,
    )
    for (const f of ['pair.py', 'signin.py']) {
      expect(py(f), f).toMatch(/^TESTING = os\.getuid\(\) != 0$/m)
      for (const m of py(f).matchAll(/os\.environ\.get\("TALOS_[A-Z_]+"\)( if TESTING else None)?/g))
        expect(m[1], `${f}: ${m[0]}`).toBe(' if TESTING else None')
    }
  })
})

describe("pair.py's own copy of the PGP word list", () => {
  it('equals packages/protocol/src/pgp-words.ts, both halves, in order', () => {
    const code = [
      'import importlib.util, json, sys',
      "spec = importlib.util.spec_from_file_location('pair', sys.argv[1])",
      'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
      'print(json.dumps({"even": list(m.PGP_EVEN), "odd": list(m.PGP_ODD)}))',
    ].join('\n')
    const r = spawnSync('python3', ['-I', '-c', code, join(ROOT, 'apps', 'windows', 'distro', 'pair.py')], {
      encoding: 'utf8',
      timeout: 20000,
    })
    const got = JSON.parse(r.stdout) as { even: string[]; odd: string[] }
    expect(got.even).toEqual([...PGP_EVEN_WORDS])
    expect(got.odd).toEqual([...PGP_ODD_WORDS])
    expect(got.odd[255]).toBe('Yucatán')
  })
})

describe('group time limits (the fleet rule, 2026-11-12)', () => {
  it.skipIf(linuxOnly)(
    "launch.py's run_group kills the whole group on its limit, nothing it started is left (Linux)",
    () => {
      const tag = `talos-rg-${process.pid}-${Date.now()}`
      const code = [
        'import importlib.util, subprocess, sys',
        `spec = importlib.util.spec_from_file_location('launch', '${join(ROOT, 'apps', 'windows', 'distro', 'launch.py')}')`,
        'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
        'try:',
        `    m.run_group(['bash', '-c', 'sleep 30 & exec -a ${tag} sleep 30'], 1, stdout=subprocess.DEVNULL)`,
        '    print("no limit")',
        'except subprocess.TimeoutExpired:',
        '    print("limit")',
      ].join('\n')
      const r = spawnSync('python3', ['-c', code], { encoding: 'utf8', timeout: 20000 })
      expect(r.stdout.trim()).toBe('limit')
      // neither the shell's background sleep nor the exec'd one survives
      expect(spawnSync('pgrep', ['-f', tag], { encoding: 'utf8' }).stdout.trim()).toBe('')
      expect(readFileSync(join(ROOT, 'apps', 'windows', 'distro', 'talos-wsl.sh'), 'utf8')).not.toMatch(
        /\btimeout (\d|--foreground)/,
      )
    },
  )
})

describe.skipIf(linuxOnly)('pair.py, run for real against a stand-in talos-app enroll --json (Linux)', () => {
  const PAIR = join(ROOT, 'apps', 'windows', 'distro', 'pair.py')
  const me = spawnSync('id', ['-un'], { encoding: 'utf8' }).stdout.trim()
  const RELAY = 'https://relay.example.com'
  const CODE = '0123456789ABCDEFGHJKMNPQRS'
  const LINK = `${RELAY}/enroll#${CODE}`
  const ev = (o: Record<string, unknown>) => `printf '%s\\r\\n' '${JSON.stringify(o)}'`
  // the stand-in runs the case's own script (pair.py gives enroll a clean environment, so it is written into the file)
  const fake = (dir: string, script: string) => {
    const f = join(dir, 'talos-app')
    writeFileSync(
      f,
      `#!/bin/bash
${script}
`,
      { mode: 0o755 },
    )
    return f
  }
  const answerPart = [
    'read -r a; a=$(printf "%s" "$a" | tr -d "\\r")',
    `if [ "$a" = y ]; then ${ev({ event: 'answered', yes: true })}; ${ev({ event: 'pinned', device_id: 'dev_123' })}; exit 0; fi`,
    `${ev({ event: 'answered', yes: false })}; exit 0`,
  ].join('\n')
  const confirm = ev({
    event: 'confirm',
    device_name: 'Her iPhone',
    words: ['aardvark', 'adroitness', 'absurd', 'adviser'],
  })
  const drive = (
    script: string,
    answer = 'y',
    relay: string | null = RELAY,
    answerAfterMs = 700,
    closeOn?: string, // the event after which stdin closes (the window was closed)
  ) => {
    const dir = mkdtempSync(join(tmpdir(), 'talos-pair-'))
    const relayFile = join(dir, 'relay')
    if (relay !== null) writeFileSync(relayFile, JSON.stringify({ v: 1, url: relay }), { mode: 0o644 })
    return new Promise<{ events: Record<string, unknown>[]; raw: string; ms: number }>((res) => {
      const at = Date.now()
      const p = spawn('python3', ['-I', PAIR], {
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          TALOS_PAIR_USER: me,
          TALOS_PAIR_APP: fake(dir, script),
          TALOS_PAIR_RELAY: relayFile,
        },
      })
      let raw = ''
      p.stdout.on('data', (b: Buffer) => {
        raw += b.toString()
        if (closeOn && !p.stdin.writableEnded && new RegExp(`"event": ?"${closeOn}"`).test(raw)) p.stdin.end()
        if (closeOn) return
        if (raw.includes('"event": "confirm"') || raw.includes('"event":"confirm"')) {
          if (!raw.includes('#sent')) {
            raw += '#sent'
            setTimeout(() => p.stdin.write(`${answer}\n`), answerAfterMs)
          }
        }
      })
      p.on('close', () =>
        res({
          raw: raw.replace('#sent', ''),
          ms: Date.now() - at,
          events: raw
            .replace('#sent', '')
            .split('\n')
            .filter((l) => l.startsWith('{'))
            .map((l) => JSON.parse(l)),
        }),
      )
    })
  }

  it('passes only four words of the PGP list, even/odd/even/odd, an accented one included', async () => {
    const link = ev({ event: 'link', link: LINK, expires_at: '2026-11-12T20:00:00Z' })
    const shown = async (words: string[]) =>
      (
        await drive([link, ev({ event: 'confirm', device_name: 'Her iPhone', words }), 'exit 0'].join('\n'))
      ).events.some((e) => e.event === 'confirm')
    expect(await shown(['Zulu', 'Yucatán', 'aardvark', 'adroitness'])).toBe(true)
    for (const words of [
      ['adroitness', 'aardvark', 'absurd', 'adviser'], // odd and even swapped
      ['aardvark', 'adroitness', 'absurd', 'Click'], // not on the list
      ['Aardvark', 'adroitness', 'absurd', 'adviser'], // case
      ['aardvark', 'Yucatan', 'absurd', 'adviser'], // the accent left out
      ['aardvark', 'adroitness', 'absurd'], // three
    ])
      expect(await shown(words), words.join(' ')).toBe(false)
  }, 60000)

  it('with no live bridge (bridge_not_live), ends with error not-ready: no link, no QR, and enroll is ended', async () => {
    const mark = join(mkdtempSync(join(tmpdir(), 'talos-pair-mark-')), 'still-running')
    const r = await drive(
      [
        ev({ event: 'warning', code: 'bridge_not_live', text: 'Main is not signed in' }),
        // what enroll does next: the link; then, if it were still alive 2 s on, a mark
        ev({ event: 'link', link: LINK, expires_at: '2026-11-12T20:00:00Z' }),
        `sleep 2; touch '${mark}'`,
        confirm,
        answerPart,
      ].join('\n'),
    )
    expect(r.events).toEqual([{ event: 'error', code: 'not-ready' }])
    expect(r.raw).not.toContain('enroll#')
    await new Promise((res) => setTimeout(res, 2500))
    expect(existsSync(mark)).toBe(false)
  }, 30000)

  it('the window closing (stdin ends) stops the pairing with no end event of its own, and enroll is ended', async () => {
    const mark = join(mkdtempSync(join(tmpdir(), 'talos-pair-mark-')), 'still-running')
    const r = await drive(
      [ev({ event: 'link', link: LINK, expires_at: '2026-11-12T20:00:00Z' }), `sleep 3; touch '${mark}'`, confirm].join(
        '\n',
      ),
      'y',
      RELAY,
      700,
      'qr',
    )
    expect(r.events.map((e) => e.event)).toEqual(['link', 'qr'])
    expect(r.ms).toBeLessThan(3000)
    await new Promise((res) => setTimeout(res, 3500))
    expect(existsSync(mark)).toBe(false)
  }, 30000)

  it('bridge_not_live after a link, or after a confirm, ends it at once with not-ready, and nothing is pinned', async () => {
    const late = ev({ event: 'warning', code: 'bridge_not_live', text: 'went away' })
    const link = ev({ event: 'link', link: LINK, expires_at: '2026-11-12T20:00:00Z' })
    const a = await drive([link, late, confirm, answerPart].join('\n'))
    expect(a.events.map((e) => e.event)).toEqual(['link', 'qr', 'error'])
    expect(a.events[2]).toEqual({ event: 'error', code: 'not-ready' })
    const b = await drive([link, confirm, late, answerPart].join('\n'))
    expect(b.events.map((e) => e.event)).toEqual(['link', 'qr', 'confirm', 'error'])
    expect(b.events.at(-1)).toEqual({ event: 'error', code: 'not-ready' })
  }, 30000)

  it('an enroll that stops with no end state (an older talos-app: no --json) ends with error enroll, never silently', async () => {
    const r = await drive(`echo "talos-app: Unknown option '--json'"; exit 1`)
    expect(r.events).toEqual([{ event: 'error', code: 'enroll' }])
  }, 30000)

  it('passes the link only when it is exactly the install relay, with the host and a QR root drew from it', async () => {
    const r = await drive(
      [ev({ event: 'link', link: LINK, expires_at: '2026-11-12T20:00:00Z' }), confirm, answerPart].join('\n'),
    )
    expect(r.events.map((e) => e.event)).toEqual(['link', 'qr', 'confirm', 'answered', 'pinned'])
    expect(r.events[0]).toEqual({
      event: 'link',
      link: LINK,
      host: 'relay.example.com',
      expires_at: '2026-11-12T20:00:00Z',
    })
    const rows = r.events[1]?.rows as string[]
    // the very matrix the bridge's own encoder makes for that link
    const code = `import { encode } from 'uqr'; console.log(JSON.stringify(encode(process.argv[1], { ecc: 'M', boostEcc: false, border: 0, maskPattern: Number(process.argv[2]) }).data.map((x) => x.map((b) => (b ? '1' : '0')).join(''))))`
    const masks = [...Array(8).keys()].map((m) =>
      JSON.parse(
        spawnSync('bun', ['-e', code, LINK, String(m)], { cwd: join(ROOT, 'apps', 'bridge'), encoding: 'utf8' }).stdout,
      ),
    )
    expect(masks.some((m) => JSON.stringify(m) === JSON.stringify(rows))).toBe(true)
  }, 30000)

  it('an fp field (the bridge key fingerprint) joins the shown link and its QR; a bad one is error link; none is as before', async () => {
    const FP = `${'A'.repeat(42)}b`
    const mk = (extra: Record<string, unknown>) =>
      ev({ event: 'link', link: LINK, expires_at: '2026-11-12T20:00:00Z', ...extra })
    const good = await drive([mk({ fp: FP }), confirm, answerPart].join('\n'))
    expect(good.events[0]).toEqual({
      event: 'link',
      link: `${LINK}&fp=${FP}`,
      host: 'relay.example.com',
      expires_at: '2026-11-12T20:00:00Z',
      fp: FP,
    })
    const rows = good.events[1]?.rows as string[]
    const code = `import { encode } from 'uqr'; console.log(JSON.stringify(encode(process.argv[1], { ecc: 'M', boostEcc: false, border: 0, maskPattern: Number(process.argv[2]) }).data.map((x) => x.map((b) => (b ? '1' : '0')).join(''))))`
    const masks = [...Array(8).keys()].map((m) =>
      JSON.parse(
        spawnSync('bun', ['-e', code, `${LINK}&fp=${FP}`, String(m)], {
          cwd: join(ROOT, 'apps', 'bridge'),
          encoding: 'utf8',
        }).stdout,
      ),
    )
    expect(masks.some((m) => JSON.stringify(m) === JSON.stringify(rows))).toBe(true)
    for (const bad of [`${'A'.repeat(42)}`, `${FP}A`, `${'A'.repeat(42)}+`, 7, null, '']) {
      const r = await drive(mk({ fp: bad }))
      expect(r.events, String(bad)).toEqual([{ event: 'error', code: 'link' }])
    }
    const none = await drive([mk({}), confirm, answerPart].join('\n'))
    expect(none.events[0]).toEqual({
      event: 'link',
      link: LINK,
      host: 'relay.example.com',
      expires_at: '2026-11-12T20:00:00Z',
    })
    // a warning with a code pair.py does not name is dropped, not shown
    const warn = await drive(
      [ev({ event: 'warning', code: 'made_up', text: 'x' }), mk({}), confirm, answerPart].join('\n'),
    )
    expect(warn.events.map((e) => e.event)).toEqual(['link', 'qr', 'confirm', 'answered', 'pinned'])
  }, 60000)

  it('passes the no_fp and old_relay warnings as their code alone, and still drops any other warning', async () => {
    const link = ev({ event: 'link', link: LINK, expires_at: '2026-11-12T20:00:00Z' })
    for (const code of ['no_fp', 'old_relay']) {
      const r = await drive(
        [ev({ event: 'warning', code, text: 'enroll text that is not shown' }), link, confirm, answerPart].join('\n'),
      )
      expect(r.events.map((e) => e.event)).toEqual(['warning', 'link', 'qr', 'confirm', 'answered', 'pinned'])
      expect(r.events[0]).toEqual({ event: 'warning', code })
    }
    const other = await drive(
      [ev({ event: 'warning', code: 'made_up', text: 'x' }), link, confirm, answerPart].join('\n'),
    )
    expect(other.events.map((e) => e.event)).toEqual(['link', 'qr', 'confirm', 'answered', 'pinned'])
  }, 60000)

  it('QR versions 11 and 12 (links of 214 to 287 bytes) are the very matrix the bridge encoder (uqr) makes, for every mask', () => {
    const lens = [213, 214, 251, 252, 260, 287]
    const py = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('pair', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps({n: [m.qr_rows('https://r.example/' + 'a' * (n - 18), mask=k) for k in range(8)] for n in map(int, sys.argv[2:])}))`
    const mine = JSON.parse(
      spawnSync('python3', ['-I', '-c', py, PAIR, ...lens.map(String)], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', TALOS_PAIR_TESTING: '1' },
      }).stdout,
    ) as Record<string, string[][]>
    const code = `import { encode } from 'uqr'; const out = {}; for (const n of process.argv.slice(1).map(Number)) out[n] = [0,1,2,3,4,5,6,7].map((k) => encode('https://r.example/' + 'a'.repeat(n - 18), { ecc: 'M', boostEcc: false, border: 0, maskPattern: k }).data.map((x) => x.map((b) => (b ? '1' : '0')).join(''))); console.log(JSON.stringify(out))`
    const theirs = JSON.parse(
      spawnSync('bun', ['-e', code, ...lens.map(String)], { cwd: join(ROOT, 'apps', 'bridge'), encoding: 'utf8' })
        .stdout,
    ) as Record<string, string[][]>
    for (const n of lens) expect(mine[String(n)], `${n} bytes`).toEqual(theirs[String(n)])
    expect(mine['287']?.[0]?.length).toBe(65) // version 12
  }, 60000)

  it('a link too long for version 12-M still shows as text, with a qr event of no rows and reason too_long', async () => {
    const long = `https://${['a', 'b', 'c', 'd', 'e'].map((c) => c.repeat(60)).join('.')}.example.com`
    const r = await drive(
      [ev({ event: 'link', link: `${long}/enroll#${CODE}`, expires_at: 'x' }), confirm, answerPart].join('\n'),
      'y',
      long,
    )
    expect(r.events[0]?.event).toBe('link')
    expect(r.events[1]).toEqual({ event: 'qr', rows: [], reason: 'too_long' })
  }, 30000)

  it('refuses a link to any other host, or one hiding the host behind a login: an error, and no QR', async () => {
    for (const link of [
      `https://evil.example.net/enroll#${CODE}`,
      `https://relay.example.com:pw@example.net/enroll#${CODE}`,
      `${RELAY}.evil.net/enroll#${CODE}`,
      `${RELAY}/enroll#${CODE}?x`,
      `${RELAY}/enroll#short`,
    ]) {
      const r = await drive(ev({ event: 'link', link, expires_at: 'x' }))
      expect(r.events, link).toEqual([{ event: 'error', code: 'link' }])
    }
  }, 60000)

  it('with no relay URL of root own, pairing does not start, and says no_relay (not "could not reach")', async () => {
    const r = await drive(ev({ event: 'link', link: LINK }), 'y', null)
    expect(r.events).toEqual([{ event: 'error', code: 'no_relay' }])
  }, 20000)

  it('asks one question only, and "pinned" with no confirm answered yes is never passed on as paired', async () => {
    const twice = await drive([ev({ event: 'link', link: LINK }), confirm, confirm, answerPart].join('\n'))
    expect(twice.events.filter((e) => e.event === 'confirm').length).toBe(1)
    const unasked = await drive(
      [ev({ event: 'link', link: LINK }), ev({ event: 'pinned', device_id: 'dev_1' })].join('\n'),
    )
    expect(unasked.events.map((e) => e.event)).toEqual(['link', 'qr', 'error'])
    const saidNo = await drive(
      [ev({ event: 'link', link: LINK }), confirm, 'read -r a', ev({ event: 'pinned', device_id: 'dev_1' })].join('\n'),
      'n',
    )
    expect(saidNo.events.some((e) => e.event === 'pinned')).toBe(false)
  }, 60000)

  it('only exactly "y" is yes: "yes", an empty line or anything else answers no', async () => {
    for (const a of ['yes', '', 'Y', 'y y'])
      expect(
        (await drive([ev({ event: 'link', link: LINK }), confirm, answerPart].join('\n'), a)).events.find(
          (e) => e.event === 'answered',
        ),
        JSON.stringify(a),
      ).toEqual({ event: 'answered', yes: false })
  }, 60000)

  it('an enroll that ignores SIGTERM is killed with its whole group, within seconds, leaving nothing', async () => {
    const tag = `talos-pair-stuck-${process.pid}`
    const r = await drive(
      [
        `trap '' TERM`,
        `(exec -a ${tag} sleep 60) &`,
        ev({ event: 'link', link: 'https://evil.example.net/x' }),
        'sleep 60',
      ].join('\n'),
    )
    expect(r.events).toEqual([{ event: 'error', code: 'link' }])
    expect(r.ms).toBeLessThan(15000)
    expect(spawnSync('pgrep', ['-f', tag], { encoding: 'utf8' }).stdout.trim()).toBe('')
  }, 30000)

  it("a child that ignores TERM is killed too, even when enroll's leader honoured TERM and went (R6-2)", async () => {
    const tag = `talos-pair-child-${process.pid}`
    const r = await drive(
      [
        `(trap '' TERM; exec -a ${tag} sleep 60) &`,
        ev({ event: 'link', link: 'https://evil.example.net/x' }),
        'sleep 60',
      ].join('\n'),
    )
    expect(r.events).toEqual([{ event: 'error', code: 'link' }])
    expect(r.ms).toBeLessThan(15000)
    expect(spawnSync('pgrep', ['-f', tag], { encoding: 'utf8' }).stdout.trim()).toBe('')
  }, 30000)

  it('nothing after an end state is passed on: a link after pinned never reaches the window (R6-5)', async () => {
    const r = await drive(
      [
        ev({ event: 'link', link: LINK }),
        confirm,
        answerPart.replace('exit 0; fi', `${ev({ event: 'link', link: LINK })}; sleep 2; exit 0; fi`),
      ].join('\n'),
    )
    expect(r.events.map((e) => e.event)).toEqual(['link', 'qr', 'confirm', 'answered', 'pinned'])
  }, 30000)

  it("a yes the tray sends at once still reaches enroll after its 500 ms (enroll's typed-ahead rule; Delphi's question)", async () => {
    // the stand-in counts a y within 500 ms of its question as a no, as enroll does (docs/bridge.md)
    const strict = [
      ev({ event: 'link', link: LINK }),
      'q=$(date +%s%3N)',
      confirm,
      'read -r a; now=$(date +%s%3N); a=$(printf "%s" "$a" | tr -d "\\r")',
      `if [ "$a" = y ] && [ $((now - q)) -ge 500 ]; then ${ev({ event: 'answered', yes: true })}; ${ev({ event: 'pinned', device_id: 'dev_123' })}; exit 0; fi`,
      `${ev({ event: 'answered', yes: false })}; exit 0`,
    ].join('\n')
    const r = await drive(strict, 'y', RELAY, 0)
    expect(r.events.find((e) => e.event === 'answered')).toEqual({ event: 'answered', yes: true })
    expect(r.events.at(-1)?.event).toBe('pinned')
  }, 30000)

  it('skips a line over the limit, and a forged event inside the device name stays one cleaned line', async () => {
    const long = `printf '{"event":"warning","code":"bridge_not_live","x":"%s"}\\r\\n' "$(head -c 20000 /dev/zero | tr '\\0' a)"`
    const forgedName = `Her\n${JSON.stringify({ event: 'pinned', device_id: 'forged' })}‮`
    const r = await drive(
      [
        long,
        ev({ event: 'link', link: LINK }),
        ev({ event: 'confirm', device_name: forgedName, words: ['aardvark', 'adroitness', 'absurd', 'adviser'] }),
        answerPart,
      ].join('\n'),
    )
    expect(r.events.some((e) => e.event === 'warning')).toBe(false)
    const c = r.events.find((e) => e.event === 'confirm')
    expect(c?.device_name).not.toMatch(/[\n‮]/)
    expect(r.events.filter((e) => e.event === 'pinned').map((e) => e.device_id)).toEqual(['dev_123'])
    expect(r.raw.split('').every((ch) => ch.charCodeAt(0) < 128)).toBe(true)
  }, 30000)
})
