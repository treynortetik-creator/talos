import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import type { MainLaunchConfig } from '@talos-app/protocol'
import { mainClaudeDir } from '../claude-dir.ts'
import { smallText } from '../fsutil.ts'
import { refreshForMain } from '../guards/own-check.ts'
import { mcpEntry } from '../mcp-config.ts'
import { NYX_MAIN_FILE } from '../nyx-agents/entry.ts'
import { billingSettingLine, loadedBillingSettings, SDK_SETTINGS_MAX_BYTES } from '../sdk-thread/checks.ts'
import { buildSdkThreadOptions } from '../sdk-thread/options.ts'
import { remoteFlag } from '../sdk-thread/remote-control.ts'
import { settingsEnvReader } from './api-reach-settings.ts'
import type { buildMainEnv } from './launch-env.ts'
import { claimOnce } from './launch-notes.ts'
import type { MainDeps } from './main-deps.ts'
import { mainMcpScope } from './main-mcp-scope.ts'
import { bypassRuledOut, mainMode } from './main-mode.ts'
import { SESSION_STATE_ENV } from './main-report-wait.ts'
import { stripSessionFlags } from './restart-rules.ts'
import {
  lastFlagValue,
  mainArgsWithGuards,
  mainSettings,
  managedSettings,
  managedSettingsDir,
  settingSources,
} from './worker-policy.ts'

export function mainSdkOptions(
  d: MainDeps,
  home: string,
  cfg: MainLaunchConfig,
  id: string,
  resume: boolean,
  env: ReturnType<typeof buildMainEnv>,
) {
  const program = d.resolveClaude(cfg.claudePath, env)
  if (!program) throw new Error('Main could not find its configured Claude executable.')
  if (!d.isDir(cfg.agentDir)) throw new Error('Main could not find its configured agent folder.')
  refreshForMain(home, env.HOME ?? home, {
    audit: d.audit,
    tell: (text) => claimOnce(text) && d.tell?.({ kind: 'lock_note', text }),
  })
  const guarded = mainArgsWithGuards(stripSessionFlags(cfg.args), home, cfg.agentDir, d, env)
  const selected = settingSources(guarded.args, env)
  const sources = [...(selected ?? ['user', 'project', 'local'])]
  const inputs = { agentDir: cfg.agentDir, talosHome: home, claudeDir: mainClaudeDir(env, env.HOME ?? home) }
  const own = mainSettings(guarded.args, cfg.agentDir, env)
  const managed = managedSettings(managedSettingsDir(), cfg.agentDir)
  const configured = mainMode(inputs, own, managed.modes, selected)
  const argv = [program]
  // Apply the settings default first so explicit launch flags still win.
  if (configured) argv.push(`--permission-mode=${configured}`)
  const allow: string[] = []
  const deny: string[] = []
  const args = guarded.args
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (/^--(remote-control|rc)=/.test(a)) continue
    if (a.startsWith('--dangerously-load-development-channels=') || a.startsWith('--channels=')) continue
    if (
      a === '--remote-control' ||
      a === '--rc' ||
      a === '--dangerously-load-development-channels' ||
      a === '--channels'
    ) {
      while (args[i + 1] && !args[i + 1]!.startsWith('-')) i++
      continue
    }
    if (a === '--allowedTools' || a === '--disallowedTools') {
      const target = a === '--allowedTools' ? allow : deny
      while (args[i + 1] && !args[i + 1]!.startsWith('-')) target.push(args[++i]!)
      continue
    }
    if (['--model', '--effort', '--setting-sources'].includes(a)) {
      i++
      continue
    }
    if (['--model=', '--effort=', '--setting-sources='].some((flag) => a.startsWith(flag))) continue
    if (a.startsWith('--settings=')) argv.push('--settings', a.slice(11))
    else if (a.startsWith('--mcp-config=')) argv.push(`--mcp-config=${resolve(cfg.agentDir, a.slice(13))}`)
    else argv.push(a)
  }
  argv.push(...remoteFlag(args)) // the host makes the SDK's call for it at each start (sdk-thread/remote-control.ts)
  argv.push(`--setting-sources=${sources.join(',')}`, resume ? '--resume' : '--session-id', id)
  const model = lastFlagValue(args, '--model')
  if (model) argv.push(`--model=${model}`)
  const settings = lastFlagValue(args, '--settings')
  const settingsJSON = settings
    ? settings.trimStart().startsWith('{')
      ? settings
      : smallText(resolve(cfg.agentDir, settings), SDK_SETTINGS_MAX_BYTES)
    : '{}'
  if (settingsJSON === null) throw new Error('Main could not read its Claude settings file.')
  const options = buildSdkThreadOptions(
    { cwd: cfg.agentDir, settingsJSON, launch: { cwd: cfg.agentDir, argv, session: 'main', env } },
    d,
  )
  if (options.permissionMode === 'bypassPermissions') options.allowDangerouslySkipPermissions = true
  if (
    options.allowDangerouslySkipPermissions &&
    bypassRuledOut(inputs, args, env, own, managed.bypassDisabled, selected)
  ) {
    delete options.allowDangerouslySkipPermissions
    if (options.permissionMode === 'bypassPermissions') options.permissionMode = 'default'
  }
  const unparsed: string[] = []
  const billing = loadedBillingSettings({
    env: options.env ?? {},
    managedSetting: options.extraArgs?.['managed-settings'],
    cwd: cfg.agentDir,
    sources,
    planSettings: settingsJSON,
    unparsed,
    ...(settings && !settings.trimStart().startsWith('{') ? { planName: basename(settings) } : {}),
  })
  if (billing.length) throw new Error(billingSettingLine(billing, 'main'))
  const effort = lastFlagValue(args, '--effort')
  if (effort && !['low', 'medium', 'high', 'xhigh', 'max'].includes(effort))
    throw new Error('Main has an unknown effort setting.')
  if (effort) options.effort = effort as NonNullable<Options['effort']>
  options.allowedTools = [...(options.allowedTools ?? []), ...allow]
  options.disallowedTools = deny
  // The app's Stop of a turn must not kill Main's background tasks: they are listed in the Your agent sheet and stopped one at a time
  // (stopTask, session/sdk-main-control.ts). Without this declaration an interrupt kills every one of them.
  options.perTaskStopAffordance = true
  // A guarded launch already has its checked MCP config. Its bridge inherits the runtime from Main.
  const bridgeRuntime = {
    TALOS_APP_MAIN_RUNTIME: 'sdk',
    // lets a talos-app server tell Main's own (live) from one a claude under Main's tools starts (server.ts)
    TALOS_APP_BRIDGE_OWNER: String(process.pid),
    TALOS_APP_MAIN_BYPASS_ALLOWED: options.allowDangerouslySkipPermissions ? '1' : '0',
  }
  options.env = { ...options.env, ...bridgeRuntime, ...SESSION_STATE_ENV }
  const mcpFile = options.extraArgs?.['mcp-config']
  // Nyx's own file (the extra lock off) only adds a server: Main still gets its in-process talos-app below, and the file rides on
  if (mcpFile && basename(mcpFile) !== NYX_MAIN_FILE) {
    const configured = JSON.parse(readFileSync(resolve(cfg.agentDir, mcpFile), 'utf8'))
    if (!configured?.mcpServers?.['talos-app']) throw new Error('Main’s MCP config needs the talos-app server.')
  } else {
    const entry = mcpEntry(resolve(dirname(fileURLToPath(import.meta.url)), '../..'), home, cfg.agentDir)
    options.mcpServers = {
      'talos-app': { ...entry, env: { ...entry.env, TALOS_APP_BRIDGE: '1', ...bridgeRuntime } },
    }
  }
  // Main had the owner's own servers and claude.ai connectors in its pane: so not strict, unless the extra lock is on or the global
  // config cannot be read. Unapproved project servers are switched off in the settings (main-mcp-scope.ts).
  const locked = argv.includes('--strict-mcp-config')
  const scope = mainMcpScope({
    cwd: cfg.agentDir,
    userHome: env.HOME ?? homedir(),
    claudeDir: inputs.claudeDir,
    env,
    loadsProject: sources.includes('project'),
    locked,
  })
  // A settings source that is not JSON at all is ignored by Claude Code, so it carries no billing key, but Talos cannot add its switched-off
  // servers to it either: Main starts strict (Talos's own servers only) and the audit names the file (never its text).
  if (unparsed.length > 0) {
    options.strictMcpConfig = true
    d.audit('main_mcp_scope_strict', { why: `settings not JSON: ${unparsed.join(', ')}` })
  } else if (scope.strict) {
    if (scope.why) d.audit('main_mcp_scope_strict', { why: scope.why })
  } else {
    let merged: string | undefined
    let ok = true
    if (scope.disable.length > 0) {
      try {
        const base = JSON.parse(settingsJSON) as Record<string, unknown>
        const had = Array.isArray(base.disabledMcpjsonServers) ? (base.disabledMcpjsonServers as unknown[]) : []
        merged = JSON.stringify({ ...base, disabledMcpjsonServers: [...new Set([...had, ...scope.disable])] })
      } catch {
        ok = false
        d.audit('main_mcp_scope_strict', { why: 'Main’s settings are not JSON' })
      }
    }
    if (ok) {
      options.strictMcpConfig = false
      if (merged !== undefined) options.settings = merged
      d.audit('main_mcp_scope', { unapprovedProjectServers: String(scope.disable.length) })
    }
  }
  const refusal = guarded.start.beforeStart?.()
  if (refusal) throw new Error(refusal)
  // what the settings' env blocks add to Main's environment, read when a connect check is due (api-reach-settings.ts)
  const reachEnv = settingsEnvReader({
    env: options.env ?? {},
    cwd: cfg.agentDir,
    sources,
    flagJSON: settingsJSON,
    managedSetting: options.extraArgs?.['managed-settings'],
  })
  return { options, limitedConnections: options.strictMcpConfig === true && !locked, reachEnv }
}
