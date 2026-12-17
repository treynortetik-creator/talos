// What a launch gets for an agent the owner approved for Nyx: the `talos-nyx` entry in Main's locked file, Main's extra config with the
// lock off, a thread's list plan, and the two read tools pre-allowed. An agent that is not approved gets none of it and has the tools
// denied; no list or proposal can add the entry. Throwaway trees only; nothing is started.
import { afterEach, test as bunTest, describe, expect } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { alwaysAllowRules } from '../src/always-rules.ts'
import { splitLine } from '../src/guards/command-line.ts'
import { mainLaunchArgs } from '../src/guards/main-launch.ts'
import { mcpLauncherPath } from '../src/guards/os-sandbox-mcp.ts'
import { mcpEntry } from '../src/mcp-config.ts'
import { NYX_ALLOW, NYX_DENY, NYX_SERVER, nyxEntry, nyxEntryProblem } from '../src/nyx-agents/entry.ts'
import { setApproved } from '../src/nyx-agents/files.ts'
import { planWorkerMcp } from '../src/supervisor/worker-mcp.ts'
import { lockRecord } from './lock-record.ts'

// the entry is built from the record of Talos's own bridge: with none (the clone sits in a temp folder) these tests skip, and say why
const { record: bridgeRecord, reason: noRecord } = lockRecord()
if (noRecord) console.warn(`skipping the Nyx launch tests: ${noRecord}`)
const test = (...a: Parameters<typeof bunTest>) => (noRecord ? bunTest.skip : bunTest)(...a)

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const put = (p: string, v: string | object) => {
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v))
}

function tree(lock: boolean, prefix = 'nyxl-') {
  const root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), prefix)))
  dirs.push(root)
  const w = {
    userHome: join(root, 'home'),
    claudeDir: join(root, 'home', '.claude'),
    talosHome: join(root, 'talos'),
    agent: join(root, 'work', 'agent'),
    bin: join(root, 'bin'),
    shared: join(root, 'shared'),
  }
  for (const d of [...Object.values(w)]) mkdirSync(d, { recursive: true })
  for (const p of ['bun', 'node', 'env', 'python3', 'bash']) {
    put(join(w.bin, p), '#!/bin/sh\nexit 0\n')
    chmodSync(join(w.bin, p), 0o755)
  }
  put(join(w.talosHome, 'config.json'), {
    ...(lock ? { os_sandbox: true } : {}),
    memory: { nyx_url: 'https://nyx.example.com/' },
  })
  put(join(w.talosHome, 'guards', 'settings.json'), { permissions: { deny: [] } })
  const b = bridgeRecord as { bun: string; bridgeDir: string }
  put(join(w.agent, '.mcp.json'), { mcpServers: { 'talos-app': mcpEntry(b.bridgeDir, w.talosHome, w.agent, b.bun) } })
  return w
}
type W = ReturnType<typeof tree>
const main = (w: W) =>
  mainLaunchArgs(['--x'], w.talosHome, {
    cwd: w.agent,
    userHome: w.userHome,
    claudeDir: w.claudeDir,
    env: { PATH: w.bin, HOME: w.userHome },
    writableRoots: [w.shared],
    ownerExcludes: () => [],
  })
const settingsOf = (w: W) =>
  JSON.parse(readFileSync(join(w.talosHome, 'guards', 'main-launch.json'), 'utf8')) as {
    permissions: { allow?: string[]; deny: string[] }
  }
const lockedFile = (w: W) =>
  JSON.parse(readFileSync(join(w.talosHome, 'guards', 'main-mcp.json'), 'utf8')) as {
    mcpServers: Record<string, { headersHelper?: string; url?: string; type?: string }>
  }

describe('Main with the extra lock on', () => {
  test('an approved Main gets the entry (through the launcher, no token) and the two tools allowed; unapproved gets the deny; removing it takes it out', () => {
    const w = tree(true)
    const none = main(w)
    expect(none.refusal).toBeUndefined()
    expect(Object.keys(lockedFile(w).mcpServers)).not.toContain(NYX_SERVER)
    expect(settingsOf(w).permissions.deny).toContain(NYX_DENY)
    expect(settingsOf(w).permissions.allow ?? []).not.toContain(NYX_ALLOW[0])

    setApproved(w.talosHome, 'main', 1)
    expect(main(w).refusal).toBeUndefined()
    const e = lockedFile(w).mcpServers[NYX_SERVER]
    expect(e).toMatchObject({ type: 'http', url: 'https://nyx.example.com/mcp' })
    expect(e?.headersHelper?.startsWith(`${mcpLauncherPath(w.talosHome)} / -- `)).toBe(true)
    expect(e?.headersHelper).toContain('--agent main')
    expect(JSON.stringify(e)).not.toMatch(/Bearer|token/i)
    expect(settingsOf(w).permissions.allow).toEqual(expect.arrayContaining(NYX_ALLOW))
    expect(settingsOf(w).permissions.deny).not.toContain(NYX_DENY)

    setApproved(w.talosHome, 'main', null)
    main(w)
    expect(Object.keys(lockedFile(w).mcpServers)).not.toContain(NYX_SERVER)
    expect(settingsOf(w).permissions.deny).toContain(NYX_DENY)
  })
})

describe('Main with the lock off', () => {
  const flag = (w: W) => `--mcp-config=${join(w.talosHome, 'guards', 'nyx-main.json')}`
  test('an approved Main gets one more, non-strict --mcp-config; not approved gets none; removing it drops it', () => {
    const w = tree(false)
    expect(main(w).args.some((a) => a.startsWith('--mcp-config'))).toBe(false)
    expect(existsSync(join(w.talosHome, 'guards', 'nyx-main.json'))).toBe(false)
    setApproved(w.talosHome, 'main', 1)
    const r = main(w)
    expect(r.args).toContain(flag(w))
    expect(r.args).not.toContain('--strict-mcp-config')
    const f = JSON.parse(readFileSync(join(w.talosHome, 'guards', 'nyx-main.json'), 'utf8')) as {
      mcpServers: Record<string, { headersHelper: string }>
    }
    expect(Object.keys(f.mcpServers)).toEqual([NYX_SERVER])
    expect(f.mcpServers[NYX_SERVER]?.headersHelper).toContain('--agent main')
    expect(r.args.slice(-1)).toEqual(['--x'])
    setApproved(w.talosHome, 'main', null)
    expect(main(w).args).not.toContain(flag(w))
  })
})

describe('a thread’s own list', () => {
  const plan = (w: W, allow: string[]) =>
    planWorkerMcp({
      allow,
      agentDir: w.agent,
      cwd: w.agent,
      home: w.userHome,
      claudeDir: w.claudeDir,
      talosHome: w.talosHome,
      threadId: 'trip',
    })

  test('an approved thread’s file has the entry; an agent that proposes mcp_allow talos-nyx gets nothing; removing the approval takes it out', () => {
    const w = tree(false)
    const asked = plan(w, [NYX_SERVER])
    expect(JSON.parse(asked?.configJSON ?? '{}').mcpServers).not.toHaveProperty(NYX_SERVER)
    expect(asked?.missing).toContain(NYX_SERVER)
    expect(asked?.denyRules).toContain(NYX_DENY)

    setApproved(w.talosHome, 'trip', 1)
    const on = plan(w, [])
    const e = JSON.parse(on?.configJSON ?? '{}').mcpServers[NYX_SERVER]
    expect(e).toMatchObject({ type: 'http', url: 'https://nyx.example.com/mcp' })
    expect(e.headersHelper).toContain('--agent trip')
    expect(on?.denyRules).not.toContain(NYX_DENY)
    expect(alwaysAllowRules(w.talosHome, 'trip')).toEqual(NYX_ALLOW)
    expect(alwaysAllowRules(w.talosHome, 'garden')).toEqual([])

    setApproved(w.talosHome, 'trip', null)
    expect(JSON.parse(plan(w, [])?.configJSON ?? '{}').mcpServers).not.toHaveProperty(NYX_SERVER)
    expect(alwaysAllowRules(w.talosHome, 'trip')).toEqual([])
  })
})

describe('the entry itself is not built from a place a session could change', () => {
  test('a bun in temp, or a helper in a writable folder, gives no entry even for an approved agent; a safe place gives one', () => {
    const w = tree(false)
    setApproved(w.talosHome, 'trip', 1)
    const b = bridgeRecord as { bun: string; bridgeDir: string }
    const base = { talosHome: w.talosHome, agent: 'trip' }
    expect(nyxEntry({ ...base, trusted: b, writable: [] })).toBeDefined()
    expect(nyxEntry({ ...base, trusted: { ...b, bunInTemp: true }, writable: [] })).toBeUndefined()
    expect(nyxEntry({ ...base, trusted: b, writable: [b.bridgeDir] })).toBeUndefined()
    expect(nyxEntry({ ...base, trusted: b, writable: [dirname(b.bun)] })).toBeUndefined()
  })
})

describe('a path with a space in it', () => {
  const b = () => bridgeRecord as { bun: string; bridgeDir: string }
  const spaced = { bun: '/opt/Talos Apps/bin/bun', bridgeDir: '/opt/Talos Apps/apps/bridge' }

  test('a bun and a bridge folder with a space give a quoted entry that reads back as the same words', () => {
    const w = tree(false)
    setApproved(w.talosHome, 'trip', 1)
    const e = nyxEntry({ talosHome: w.talosHome, agent: 'trip', trusted: spaced, writable: [] }) as {
      headersHelper: string
    }
    expect(e.headersHelper).toBe(
      `'/opt/Talos Apps/bin/bun' --no-env-file '--config=/opt/Talos Apps/apps/bridge/bunfig.toml' ` +
        `'/opt/Talos Apps/apps/bridge/src/nyx-agents/header-helper.ts' --home ${w.talosHome} --agent trip`,
    )
    expect(splitLine(e.headersHelper)?.slice(0, 4)).toEqual([
      spaced.bun,
      '--no-env-file',
      `--config=${spaced.bridgeDir}/bunfig.toml`,
      `${spaced.bridgeDir}/src/nyx-agents/header-helper.ts`,
    ])
    expect(nyxEntryProblem(spaced, [])).toBeNull()
  })

  test('a Talos home with a space is quoted, and an agent name with one too', () => {
    const w = tree(false, 'nyxl home-')
    setApproved(w.talosHome, 'my trip', 1)
    const e = nyxEntry({ talosHome: w.talosHome, agent: 'my trip', trusted: b(), writable: [] }) as {
      headersHelper: string
    }
    expect(e.headersHelper.endsWith(` --home '${w.talosHome}' --agent 'my trip'`)).toBe(true)
    expect(splitLine(e.headersHelper)?.slice(-4)).toEqual(['--home', w.talosHome, '--agent', 'my trip'])
  })

  test('a real shell mark is still refused, and the problem names the character', () => {
    const w = tree(false)
    setApproved(w.talosHome, 'trip', 1)
    const base = { talosHome: w.talosHome, agent: 'trip', writable: [] as string[] }
    for (const bad of ['/opt/a;b/bun', '/opt/a b$/bun', "/opt/it's/bun", '/opt/a\\tb/bun'])
      expect(nyxEntry({ ...base, trusted: { ...spaced, bun: bad } })).toBeUndefined()
    expect(nyxEntryProblem({ ...spaced, bun: '/opt/a;b/bun' }, [])).toContain(
      'bun path has a character a shell reads (";")',
    )
    expect(nyxEntryProblem({ ...spaced, bridgeDir: '/opt/a b$/bridge' }, [])).toContain('bunfig path')
  })

  test('Main with the lock on, and with it off, gets the entry from a Talos home with a space', () => {
    const on = tree(true, 'nyxl home-')
    setApproved(on.talosHome, 'main', 1)
    expect(main(on).refusal).toBeUndefined()
    const e = lockedFile(on).mcpServers[NYX_SERVER]
    expect(e?.headersHelper?.startsWith(`'${mcpLauncherPath(on.talosHome)}' / -- `)).toBe(true)
    expect(splitLine(e?.headersHelper ?? '')).toContain(on.talosHome)
    expect(settingsOf(on).permissions.deny).not.toContain(NYX_DENY)

    const off = tree(false, 'nyxl home-')
    setApproved(off.talosHome, 'main', 1)
    const flag = `--mcp-config=${join(off.talosHome, 'guards', 'nyx-main.json')}`
    expect(main(off).args).toContain(flag)
    const f = JSON.parse(readFileSync(join(off.talosHome, 'guards', 'nyx-main.json'), 'utf8')) as {
      mcpServers: Record<string, { headersHelper: string }>
    }
    expect(splitLine(f.mcpServers[NYX_SERVER]?.headersHelper ?? '')).toContain(off.talosHome)
  })

  test('a thread in a Talos home with a space gets the entry in its plan', () => {
    const w = tree(false, 'nyxl home-')
    setApproved(w.talosHome, 'trip', 1)
    const p = planWorkerMcp({
      allow: [],
      agentDir: w.agent,
      cwd: w.agent,
      home: w.userHome,
      claudeDir: w.claudeDir,
      talosHome: w.talosHome,
      threadId: 'trip',
    })
    const e = JSON.parse(p?.configJSON ?? '{}').mcpServers?.[NYX_SERVER]
    expect(splitLine(e?.headersHelper ?? '')).toContain(w.talosHome)
    expect(p?.denyRules).not.toContain(NYX_DENY)
  })
})
