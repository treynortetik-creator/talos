// Claude Code's own one-time prompts and notices, pre-set in every thread session's settings (issue 1439). Split out of worker-spec.ts to keep that file under the size limit. The Mac's twin is
// WorkerSpec.quietNoticeSettings in apps/desktop (its comment names where each key comes from: the Claude Code settings reference).
/**
 * How many days Claude Code keeps its own record of a conversation (`cleanupPeriodDays`; its default is 30). Every session sweeps the
 * records of ALL of them when it starts, so each `claude` Talos starts carries this, the short checks included. Zero is refused by
 * Claude Code; a hundred years is "for good".
 */
export const CLAUDE_KEEP_DAYS = 36_500

/**
 * Claude Code's own one-time prompts and notices, turned off in every thread session's settings (issue 1439; the twin of the Mac's
 * WorkerSpec.quietNoticeSettings, whose comment names where each key comes from: the Claude Code settings reference). Each only hides a
 * notice; none answers a consent question for the owner (never skipDangerousModePermissionPrompt, skipAutoPermissionPrompt or
 * enableAllProjectMcpServers). `cleanupPeriodDays` rides along: it keeps the thread's conversation. `tui: "default"` is the classic renderer, which keeps the "Try the new fullscreen renderer?" offer away.
 */
export const QUIET_NOTICE_SETTINGS = {
  feedbackSurveyRate: 0,
  spinnerTipsEnabled: false,
  awaySummaryEnabled: false,
  tui: 'default',
  cleanupPeriodDays: CLAUDE_KEEP_DAYS,
} as const
/**
 * `autoCompactWindow` is NOT written: a key in the `--settings` file outranks the owner's own `~/.claude/settings.json`, so it would silently
 * replace a window the owner set. The one-time "compact near 400k" question is answered `Keep` by the supervisor instead (QuietNotice).
 */
