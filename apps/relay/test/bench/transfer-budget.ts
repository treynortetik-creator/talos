// Byte budgets for what the relay sends an app on reconnect, catch-up, thread open and busy turns. Idea adapted from T3 Code's
// transferBudgetViolations (MIT, see THIRD_PARTY_NOTICES.md). A ceiling is the measured baseline plus 15%, rounded up.
export type TransferRun = { scenario: string; bytes: number; frames: number }

export const BUDGET_HEADROOM = 1.15

export function budgetFor(baseline: number): number {
  return Math.ceil(baseline * BUDGET_HEADROOM)
}

/** Measured baselines in bytes of everything the app receives after it asks (frames as UTF-8 JSON text). */
export const TRANSFER_BASELINES: Record<string, number> = {
  'idle-reconnect': 2069, // one `ready`
  'reconnect-after-10': 5758, // `ready` + one catch-up page
  'reconnect-after-500': 181761, // `ready` + every catch-up page
  'thread-open-50': 10488, // one signed history page
  'busy-turn-status': 3600, // 20 `status` frames
  'busy-turn-quiet-lines': 4690, // 20 `quiet.lines` frames
}

/** Ceilings in bytes: each baseline plus the headroom. */
export const TRANSFER_BUDGETS: Record<string, number> = Object.fromEntries(
  Object.entries(TRANSFER_BASELINES).map(([k, v]) => [k, budgetFor(v)]),
)

/** One line per run that is over its budget, or has no budget at all. Empty means every run is within budget. */
export function transferBudgetViolations(runs: readonly TransferRun[], budgets: Record<string, number>): string[] {
  const out: string[] = []
  for (const r of runs) {
    const max = budgets[r.scenario]
    if (max === undefined) out.push(`${r.scenario}: no byte budget set (measured ${r.bytes} B)`)
    else if (r.bytes > max) out.push(`${r.scenario}: ${r.bytes} B over its ${max} B budget (${r.frames} frames)`)
  }
  return out
}
