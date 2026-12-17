// Adapted from t3code apps/web/src/onboarding/providerReadiness.logic.ts, commit a22a4f9bba.
// MIT, Copyright (c) 2026 T3 Tools Inc. See THIRD_PARTY_NOTICES.md.
import type { ReadinessReport } from '@talos-app/protocol'

export function claudeRow(report: ReadinessReport | null, computer: string, needsSignIn: boolean) {
  const install = report?.claude.install
  if (install && install.phase !== 'done' && install.phase !== 'failed')
    return { status: 'Installing', detail: `Installing Claude on ${computer}…` }
  if (!report) return { status: 'Checking…' }
  const { claude, account } = report
  // Install action stub: the owner runs the installer on the computer. Its next
  // readiness report supplies claude.install while it runs and the probe result afterwards.
  if (!claude.found || claude.tooOld)
    return {
      status: claude.found ? 'Update' : 'Install',
      detail: install?.reason ?? `${claude.found ? 'Update' : 'Install'} Claude Code on ${computer}.`,
    }
  if (needsSignIn || account.signedIn === false)
    return { status: 'Sign in', detail: account.problem ?? `Sign in to Claude on ${computer}.` }
  if (account.problem) return { status: 'Needs attention', detail: account.problem }
  // The probe finished, found Claude and a signed-in account, but `--version` gave nothing readable: say so, never sit on Checking…
  if (claude.tooOld === null && account.signedIn === true)
    return {
      status: 'Needs attention',
      detail: `Talos found Claude on ${computer} but could not read its version. Run \`claude --version\` there; if it fails, reinstall or update Claude Code, then choose Check again.`,
    }
  if (claude.tooOld !== false || !account.signedIn || !account.planLabel) return { status: 'Checking…' }
  return { status: 'Ready', detail: account.planLabel }
}
