// Claude Code's own one-time prompts and notices, pre-set in every thread session's settings (issue 1439), and the top-level settings keys a
// worker's settings may hold. Split out of worker-spec.ts to keep that file under the size limit. The Mac's twin is
// WorkerSpec.quietNoticeSettings in apps/desktop (its comment names where each key comes from: the Claude Code settings reference).
/**
 * Claude Code's own one-time prompts and notices, turned off in every thread session's settings (issue 1439; the twin of the Mac's
 * WorkerSpec.quietNoticeSettings, whose comment names where each key comes from: the Claude Code settings reference). Each only hides a
 * notice; none answers a consent question for the owner (never skipDangerousModePermissionPrompt, skipAutoPermissionPrompt or
 * enableAllProjectMcpServers). `tui: "default"` is the classic renderer, which keeps the "Try the new fullscreen renderer?" offer away.
 */
export const QUIET_NOTICE_SETTINGS = {
  feedbackSurveyRate: 0,
  spinnerTipsEnabled: false,
  awaySummaryEnabled: false,
  tui: 'default',
} as const
/**
 * `autoCompactWindow` is NOT written: a key in the `--settings` file outranks the owner's own `~/.claude/settings.json`, so it would silently
 * replace a window the owner set. The one-time "compact near 400k" question is answered `Keep` by the supervisor instead (QuietNotice).
 */

/** The top-level keys buildWorkerSpec writes: a rooted session's settings hold no other (Fable R4-2). */
export const WORKER_SETTINGS_KEYS = new Set([
  'enabledPlugins',
  'env',
  'pluginConfigs',
  'effortLevel',
  'disableClaudeAiConnectors',
  'deniedMcpServers',
  'hooks',
  'permissions',
  'disableSkillShellExecution',
  'statusLine',
  'sandbox',
  'autoContinueAtUsageLimit',
  'feedbackSurveyRate',
  'spinnerTipsEnabled',
  'awaySummaryEnabled',
  'tui',
  'autoMemoryDirectory',
  'autoMemoryEnabled',
])
