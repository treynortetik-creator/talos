// The Windows keep-alive task (apps/windows/keepalive-task.ps1) and its marker. There is no Windows here: the script's text is
// read for what must never change, and the one command it runs INSIDE the distro is pulled out of it and run with a stand-in
// `sleep`, so the marker `talos-app doctor` reads (apps/bridge/src/doctor-wsl.ts readKeepAlive) is what the real hold writes.
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ROOT } from './size-report.ts'

const PS1 = readFileSync(join(ROOT, 'apps', 'windows', 'keepalive-task.ps1'), 'utf8')
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('keepalive-task.ps1', () => {
  it('opens the named distro through --exec, never the default distro or a login shell', () => {
    expect(PS1).toMatch(/wsl\.exe -d \$Distro --exec \/bin\/sh -c/)
    expect(PS1).not.toMatch(/--exec \/bin\/sh -lc/)
    expect(PS1).toMatch(/\[Parameter\(Mandatory = \$true\)\]\[string\]\$Distro/)
  })

  it('needs no administrator and registers for this user only', () => {
    expect(PS1).toContain('-RunLevel Limited')
    expect(PS1).toContain('-LogonType $logonType')
    expect(PS1).not.toMatch(/RunLevel Highest/)
  })

  it('Logon is the default trigger and keeps the interactive principal (R1-7: the fallback)', () => {
    expect(PS1).toContain("[ValidateSet('Logon', 'Startup')][string]$Trigger = 'Logon'")
    expect(PS1).toContain('New-ScheduledTaskTrigger -AtLogOn -User $user')
    expect(PS1).toContain("'S4U' } else { 'Interactive' }")
  })

  it('Startup uses an at-startup trigger and S4U, the user’s own account, and never stores a password', () => {
    expect(PS1).toContain('New-ScheduledTaskTrigger -AtStartup')
    expect(PS1).toContain("if ($Trigger -eq 'Startup') { 'S4U' }")
    expect(PS1).not.toMatch(/-Password|LogonType Password|RunLevel Highest|\$cred/i)
  })

  it('refuses a distro name that is not a plain name, and one WSL does not list', () => {
    expect(PS1).toContain("'^[A-Za-z0-9._-]+$'")
    expect(PS1).toContain('WSL has no distro named')
  })

  it('restarts the hold when WSL ends it, and is removable', () => {
    expect(PS1).toContain('-RestartCount 999')
    expect(PS1).toContain('[switch]$Remove')
    expect(PS1).toContain('Unregister-ScheduledTask')
  })

  describe('the command it runs inside the distro', () => {
    const inside = (/\$inside = '([^']+)'/.exec(PS1)?.[1] ?? '').replace('@TRIGGER@', 'startup')

    it('is there, and holds with sleep infinity', () => {
      expect(inside).toContain('exec sleep infinity')
    })

    it('writes the trigger after the pid, in the words the doctor reads (R1-7)', () => {
      expect(inside).toContain('echo $$ startup >')
      expect(/@TRIGGER@/.test(PS1)).toBe(true)
      expect(PS1).toContain('$Trigger.ToLower()')
    })

    it('writes the holder’s pid to the marker the doctor reads, and the pid is the sleep (exec keeps it)', () => {
      const dir = mkdtempSync(join(tmpdir(), 'talos-keepalive-task-'))
      dirs.push(dir)
      // stand-ins: `sleep` records its own pid and the args, and ends; `id` answers a fixed uid; /dev/shm is a scratch folder
      mkdirSync(join(dir, 'bin'))
      mkdirSync(join(dir, 'shm'))
      writeFileSync(join(dir, 'bin', 'sleep'), `#!/bin/sh\necho "$$ $*" > "${dir}/sleep-ran"\n`)
      writeFileSync(join(dir, 'bin', 'id'), '#!/bin/sh\necho 1000\n')
      chmodSync(join(dir, 'bin', 'sleep'), 0o755)
      chmodSync(join(dir, 'bin', 'id'), 0o755)
      const cmd = inside.replace('/dev/shm/', `${dir.replaceAll(' ', '\\ ')}/shm/`)
      const r = spawnSync('/bin/sh', ['-c', cmd], { env: { PATH: `${dir}/bin:/usr/bin:/bin` }, encoding: 'utf8' })
      expect(r.status).toBe(0)
      const marker = readFileSync(join(dir, 'shm', 'talos-keepalive-1000.pid'), 'utf8').trim()
      const ran = readFileSync(join(dir, 'sleep-ran'), 'utf8').trim()
      expect(marker).toMatch(/^\d+ startup$/)
      expect(ran).toBe(`${marker.split(' ')[0]} infinity`)
    })

    it('still holds when the marker cannot be written', () => {
      const dir = mkdtempSync(join(tmpdir(), 'talos-keepalive-task-'))
      dirs.push(dir)
      mkdirSync(join(dir, 'bin'))
      writeFileSync(join(dir, 'bin', 'sleep'), `#!/bin/sh\necho held > "${dir}/sleep-ran"\n`)
      writeFileSync(join(dir, 'bin', 'id'), '#!/bin/sh\necho 1000\n')
      chmodSync(join(dir, 'bin', 'sleep'), 0o755)
      chmodSync(join(dir, 'bin', 'id'), 0o755)
      const cmd = inside.replace('/dev/shm/', `${dir.replaceAll(' ', '\\ ')}/no-such-folder/`)
      const r = spawnSync('/bin/sh', ['-c', cmd], { env: { PATH: `${dir}/bin:/usr/bin:/bin` }, encoding: 'utf8' })
      expect(r.status).toBe(0)
      expect(readFileSync(join(dir, 'sleep-ran'), 'utf8').trim()).toBe('held')
    })
  })
})
