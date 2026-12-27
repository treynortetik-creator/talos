// The thread-session numbers and the MCP allow list's fixed parts have one source, packages/protocol, and the Mac app's Swift
// must say the same (P3d3). These read the Swift sources and fail when either side drifts.
// gate-reads: apps/desktop/Tests/TalosDesktopCoreTests/WorkerHookTests.swift apps/desktop/Tests/TalosDesktopCoreTests/SpecHashTests.swift apps/desktop/Tests/TalosDesktopCoreTests/ThreadStateHookTests.swift apps/desktop/Tests/TalosDesktopCoreTests/WorkerPreToolTests.swift
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  MCP_ALWAYS_DENIED,
  MCP_CHANNEL_PLUGINS,
  MCP_CONNECTOR_DENY,
  MCP_CONNECTOR_PREFIX,
  MCP_NEVER_OPEN,
  THREAD_FOLDER_ALLOWED_ENV,
  THREAD_FOLDER_ALLOWED_KEYS,
  THREAD_FOLDER_ALLOWED_PERMISSION_KEYS,
  THREAD_FOLDER_ENV_VALUES,
  THREAD_FOLDER_REFUSED_FRONTMATTER_KEYS,
  WORKER_MCP_APP,
  workerMcpConfigPath,
} from '@talos-app/protocol'
import { PRE_TOOL_SCRIPT } from '../../src/supervisor/pretool-hook.ts'
import { workerHookDir } from '../../src/supervisor/worker-hook.ts'
import { modeOf } from '../../src/supervisor/worker-policy.ts'
import { HOOK_CLEAN_LINE, HOOK_LANG, HOOK_PASS_ENV, permissionHookCommand } from '../../src/supervisor/worker-spec.ts'

const SRC = join(import.meta.dir, '../../../desktop/Sources')
const swift = (rel: string) => readFileSync(join(SRC, rel), 'utf8')

// what the planner fixes for the hook's process (worker-spec.ts HookFixed)
const FIXED = { talosHome: '/home/alex/.talos', home: '/home/alex', thread: 'trip' }

describe('the MCP allow list’s fixed parts are WorkerMcp.swift’s', () => {
  const mcp = swift('TalosDesktopCore/WorkerMcp.swift')
  const list = (name: string) => {
    const m = new RegExp(`static let ${name} = \\[([^\\]]*)\\]`).exec(mcp)
    if (!m) throw new Error(`no ${name} in WorkerMcp.swift`)
    return [...(m[1] as string).matchAll(/"([^"]+)"/g)].map((x) => x[1])
  }
  it('the app server, the servers no list opens, the connector prefix, the channel plugins, the connector deny rule', () => {
    expect(mcp).toContain(`static let appName = "${WORKER_MCP_APP}"`)
    expect(list('neverOpen')).toEqual([...MCP_NEVER_OPEN])
    expect(list('alwaysDenied')).toEqual([...MCP_ALWAYS_DENIED])
    expect(mcp).toContain(`name.lowercased().hasPrefix("${MCP_CONNECTOR_PREFIX}")`)
    expect(mcp).toContain(`[${MCP_CHANNEL_PLUGINS.map((p) => `"${p}"`).join(', ')}].contains(`)
    expect(mcp).toContain(`"${MCP_CONNECTOR_DENY}"`)
    expect(mcp).toContain('"\\(talosHome)/workers/\\(threadId)/mcp/mcp.json"')
    expect(workerMcpConfigPath('/h/.talos', 'trip')).toBe('/h/.talos/workers/trip/mcp/mcp.json')
  })
})

describe('the thread session’s permission hook is WorkerHook.swift’s', () => {
  // the hook's rules, and where it comes from on the Mac (the app bundle's own copy, checked by its code signature)
  const hookSwift =
    swift('TalosDesktopCore/WorkerHook.swift') +
    swift('TalosDesktopCore/WorkerHookSource.swift') +
    swift('TalosDesktopCore/WorkerHookPython.swift')
  it('the copy’s folder and the command the settings run', () => {
    expect(workerHookDir('/h/.talos')).toBe('/h/.talos/workers/_hook')
    expect(hookSwift).toContain('talosHome + "/workers/_hook"')
    // ONE command on both (the Linux twin's review, then the Mac's R1-1): the session's own shell only assigns and calls `exec`;
    // `env -i` starts a second, clean /bin/sh with only the fixed values and the named pass-through, which tests for the copy and
    // runs the interpreter isolated (-I -S). The Mac's own test holds WorkerHook.command to this text (WorkerHookTests.swift); the
    // Linux command is that text with its locale (a Linux box may have no en_US.UTF-8; C.UTF-8 is always there).
    const macTest = readFileSync(join(SRC, '../Tests/TalosDesktopCoreTests/WorkerHookTests.swift'), 'utf8')
    const macLiteral = /cmd == "(f='\/home\/alex\/\.talos\/workers\/_hook\/permission-relay\.py'; exec [^\n]*)"\)/.exec(
      macTest,
    )?.[1]
    if (!macLiteral) throw new Error('control: the Mac test holds the command to a literal')
    const macCommand = macLiteral.replaceAll('\\"', '"')
    const macPython = /"\$f" '([^']+)'$/.exec(macCommand)?.[1] as string
    expect(
      permissionHookCommand('/home/alex/.talos/workers/_hook/permission-relay.py', macPython, {
        talosHome: '/home/alex/.talos',
        home: '/home/alex',
        thread: 'trip',
      }),
    ).toBe(macCommand.replace('LANG=en_US.UTF-8', `LANG=${HOOK_LANG}`))
    expect(hookSwift).toContain(`static let cleanLine = "${HOOK_CLEAN_LINE.replaceAll('"', '\\"')}"`)
    expect(hookSwift).toContain(
      `static let passedThrough = [\n    ${HOOK_PASS_ENV.slice(0, 5)
        .map((k) => `"${k}"`)
        .join(', ')},`,
    )
    // and the folder the hook reads again at every prompt, named the same way on both
    const withFolder = permissionHookCommand('/s.py', '/p', { ...FIXED, folder: '/w/trip', folderHooksCount: false })
    expect(withFolder).toContain(
      " TALOS_APP_PERM_HOOK_SOURCE=worker TALOS_APP_HOOK_CHECK_DIR='/w/trip' TALOS_APP_HOOK_CHECK_HOOKS=0 ",
    )
    expect(hookSwift).toContain(
      '"TALOS_APP_HOOK_CHECK_DIR=\\(quote($0))", "TALOS_APP_HOOK_CHECK_HOOKS=\\(s.folderHooksCount ? "1" : "0")"',
    )
  })
  // The folder settings a thread session's start allows, on Linux and the Mac, are the ones its hook allows at every prompt: ONE
  // table (packages/protocol/tables/thread-folder-settings.json), which the Swift app and kit/hooks/permission-relay.py are held to.
  it('the folder settings allow-lists: the shared table, the Mac’s and the hook script’s', () => {
    const folder = swift('TalosDesktopCore/WorkerHookFolder.swift')
    const relay = readFileSync(join(import.meta.dir, '../../../../kit/hooks/permission-relay.py'), 'utf8')
    const list = (text: string, re: RegExp) =>
      [...(re.exec(text)?.[1] ?? '').matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort()
    const tableEnv = [...THREAD_FOLDER_ALLOWED_ENV].sort()
    const tableKeys = [...THREAD_FOLDER_ALLOWED_KEYS].sort()
    const tablePerms = [...THREAD_FOLDER_ALLOWED_PERMISSION_KEYS].sort()
    expect(tableEnv.length).toBe(19)
    expect(tableEnv).toContain('MAX_THINKING_TOKENS')
    expect(tableEnv).not.toContain('CLAUDE_CODE_SHELL_PREFIX')
    expect(tableKeys).toEqual([
      '$schema',
      'alwaysThinkingEnabled',
      'claudeMdExcludes',
      'env',
      'includeCoAuthoredBy',
      'model',
      'outputStyle',
      'permissions',
      'skillOverrides',
    ])
    expect(tablePerms).toEqual(['ask', 'defaultMode', 'deny'])
    expect(list(folder, /allowedEnv: Set<String> = \[([^\]]*)\]/)).toEqual(tableEnv)
    expect(list(folder, /allowedKeys: Set<String> = \[([^\]]*)\]/)).toEqual(tableKeys)
    expect(list(folder, /allowedPermissionKeys: Set<String> = \[([^\]]*)\]/)).toEqual(tablePerms)
    expect(list(relay, /ALLOWED_ENV = frozenset\(\(([^)]*)\)\)/)).toEqual(tableEnv)
    // our own switch only with the words the kit reads, the same on all three
    const values = [...(THREAD_FOLDER_ENV_VALUES.get('TALOS_RECALL_RERANK') ?? [])].sort()
    expect([...THREAD_FOLDER_ENV_VALUES.keys()]).toEqual(['TALOS_RECALL_RERANK'])
    expect(list(folder, /allowedEnvValues[^=]*= \[\s*"TALOS_RECALL_RERANK": \[([^\]]*)\]/)).toEqual(values)
    expect(list(relay, /ALLOWED_ENV_VALUES = \{\s*"TALOS_RECALL_RERANK": \(([^)]*)\)/)).toEqual(values)
    expect(list(relay, /ALLOWED_KEYS = frozenset\(\(([^)]*)\)\)/)).toEqual(tableKeys)
    expect(list(relay, /ALLOWED_PERMISSION_KEYS = frozenset\(\(([^)]*)\)\)/)).toEqual(tablePerms)
    // the subagent, skill and command frontmatter keys that refuse a start (WorkerFolderTree.swift), the hook's the same
    const tree = swift('TalosDesktopCore/WorkerFolderTree.swift')
    const swiftRefused = list(tree, /refusedFrontmatterKeys: Set<String> = \[([^\]]*)\]/)
    expect(swiftRefused).toEqual(['allowed-tools', 'hooks', 'mcpServers', 'permissionMode'])
    expect(list(relay, /REFUSED_FRONTMATTER_KEYS = frozenset\(\(([^)]*)\)\)/)).toEqual(swiftRefused)
    expect([...THREAD_FOLDER_REFUSED_FRONTMATTER_KEYS].sort()).toEqual(swiftRefused)
    // both commands name the folder, so the hook reads it again at every prompt on both
    expect(swift('TalosDesktopCore/WorkerHook.swift')).toContain('"TALOS_APP_HOOK_CHECK_DIR=')
    expect(readFileSync(join(import.meta.dir, '../../src/supervisor/worker-spec.ts'), 'utf8')).toContain(
      'TALOS_APP_HOOK_CHECK_DIR',
    )
  })
})

// The PreToolUse hook (the tool_use id record the permission hook looks its call up by): the Mac runs the same script text, in the
// same clean `env -i` command, with the same entry shape (no matcher, timeout 5), as pretool-hook.ts.
describe('the PreToolUse hook is the Mac’s', () => {
  const pre = swift('TalosDesktopCore/WorkerPreTool.swift')
  it('the script text is the same, line for line', () => {
    const m = /static let script = #"""\n([\s\S]*?)\n"""#/.exec(pre)
    expect(m?.[1]).toBe(PRE_TOOL_SCRIPT)
  })
})

describe('the privilege ceiling’s modes are the same on both sides (issue 2119)', () => {
  const ceiling = swift('TalosDesktopCore/PrivilegeCeiling.swift')
  it('the ranks', () => {
    const table = /static let ranks: \[String: Int\] = \[([^\]]*)\]/.exec(ceiling)?.[1] ?? ''
    const ranks = [...table.matchAll(/"(\w+)": (\d)/g)].map((m) => [m[1] as string, Number(m[2])] as const)
    expect(ranks.map(([name]) => name)).toEqual([
      'plan',
      'dontAsk',
      'default',
      'acceptEdits',
      'auto',
      'bypassPermissions',
    ])
    for (const [name, rank] of ranks) expect(modeOf([], name).rank, name).toBe(rank)
  })
})
