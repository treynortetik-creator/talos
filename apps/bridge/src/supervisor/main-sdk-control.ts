// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
import { unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { AGENT_REQUEST_MIN_GAP_MS, AgentConfig } from '@talos-app/protocol'
import { readJsonFile } from '../fsutil.ts'
import { ownerZone } from '../router/owner-zone.ts'
import { hitForResult, isUsageLimit, MAIN_SDK_ERROR_LINE, type UsageLimitHit } from '../router/stop-reason-words.ts'
import type { MainAsks } from '../sdk-thread/main-asks.ts'
import type { SdkMessage, SdkQuery } from '../sdk-thread/port.ts'
import { readSmallFile } from '../small-file.ts'
import type { MainDeps } from './main-deps.ts'
import { mainModeLabels, rememberMainMode } from './main-permission-state.ts'
import { modeOf } from './worker-policy.ts'

export const mainPermissionPath = (home: string) => join(home, 'sdk-host-requests', '.main-permission')

/** The bridge already checked consent. Claim once, then check the settings lock again before touching this life. */
export async function applyMainPermission(
  home: string,
  child: SdkQuery,
  started: number,
  now: number,
  /** Read when the mode is saved: the CLI can report a new session id while setPermissionMode is pending. */
  session: () => string,
  life: { closed: AbortSignal; asks: MainAsks; tell: MainDeps['tell'] },
): Promise<string | undefined> {
  const file = mainPermissionPath(home)
  const raw = readSmallFile(file, 4096)
  if (raw.kind === 'absent') return
  try {
    unlinkSync(file)
    if (raw.kind !== 'data') throw Error()
    const r = JSON.parse(raw.text)
    const config = AgentConfig.safeParse(readJsonFile(join(home, 'config.json')))
    if (!config.success || config.data.settings_lock)
      return 'Main kept its permission mode because its settings are locked or unreadable.'
    if (
      r?.action !== 'set_permission_mode' ||
      r.v !== 1 ||
      !Number.isFinite(r.ts) ||
      r.ts < started ||
      r.ts > now ||
      now - r.ts > AGENT_REQUEST_MIN_GAP_MS
    )
      return 'The permission request expired. Ask Main again.'
    const mode =
      r.mode === 'ask' ? 'default' : r.mode === 'auto' ? 'auto' : r.mode === 'bypass' ? 'bypassPermissions' : undefined
    if (!mode || !child.setPermissionMode) throw Error()
    const label = mainModeLabels[mode]
    const narrower = modeOf([], mode).rank <= modeOf([], life.asks.permissionMode ?? null).rank
    // Close runs before a replacement reads its launch settings, even if the old query never answers.
    const closed = () => {
      let detail = 'The previous permission setting still applies.'
      if (narrower) {
        try {
          rememberMainMode(home, session(), mode)
          detail = `The saved setting for this conversation is ${label}.`
        } catch {
          detail = 'Main could not save the new permission setting.'
        }
      }
      life.tell?.({ kind: 'sdk_line', text: `Main stopped before it confirmed ${label}. ${detail}` })
    }
    life.closed.addEventListener('abort', closed, { once: true })
    try {
      await child.setPermissionMode(mode)
      if (life.closed.aborted) return
      life.asks.setMode(mode)
      rememberMainMode(home, session(), mode)
      return `Main changed its permission mode to ${label}.`
    } finally {
      life.closed.removeEventListener('abort', closed)
    }
  } catch {
    return 'Main could not change its permission mode.'
  }
}

type Result = SdkMessage & {
  terminal_reason?: unknown
  api_error_status?: unknown
  is_error?: unknown
  errors?: unknown
  stop_reason?: unknown
}
/** What a result's usage-limit line needs: the hit it may name (stop-reason-words.ts hitForResult), the time, and the owner's zone from config.json. */
export function resultLimit(
  msg: SdkMessage,
  turnHit: UsageLimitHit | undefined,
  remembered: UsageLimitHit | undefined,
  nowMs: number,
  home: string,
): { hit?: UsageLimitHit; nowMs: number; zone?: string } {
  const hit = hitForResult(msg as { result?: unknown; errors?: unknown }, turnHit, remembered, nowMs)
  const zone = ownerZone(home)
  return { ...(hit ? { hit } : {}), nowMs, ...(zone ? { zone } : {}) }
}

/** The owner's permission request, applied to the live child; one call at a time, so a stuck control call never holds the host's tick. */
export class MainPermissionFollow {
  private changing: SdkQuery | null = null
  get pending() {
    return this.changing !== null
  }
  tick(
    child: SdkQuery,
    home: string,
    started: number,
    now: number,
    session: () => string,
    life: {
      closed: AbortSignal
      asks: MainAsks
      tell: MainDeps['tell']
      current: () => SdkQuery | null
      audit: (event: string) => void
    },
  ): void {
    if (this.changing === child) return
    this.changing = child
    void applyMainPermission(home, child, started, now, session, life)
      .then((text) => {
        if (child === life.current() && text) life.tell?.({ kind: 'sdk_line', text })
      })
      .catch(() => life.audit('main_sdk_permission_request_failed'))
      .finally(() => {
        if (this.changing === child) this.changing = null
      })
  }
}

/** An explicit abort wins even in a success envelope. Only fixed owner-facing words leave the trace. */
export function mainResultLine(
  r: Result,
  limit?: { hit?: UsageLimitHit; nowMs: number; zone?: string },
  signInTold = false,
): string | undefined {
  if (signInTold) return // the sign-in line is the owner's one line for this turn
  const reason = r.terminal_reason
  if (reason === 'aborted_tools' || reason === 'aborted_streaming') return
  const errors = Array.isArray(r.errors)
    ? r.errors
        .filter((s): s is string => typeof s === 'string' && !s.startsWith('[ede_diagnostic]'))
        .join(' ')
        .toLowerCase()
    : ''
  if (r.subtype !== 'success' && /interrupt|cancel/.test(errors)) return
  if (r.stop_reason === 'refusal') return MAIN_SDK_ERROR_LINE.refusal
  if (r.api_error_status === 429 || /rate.limit|usage limit/.test(errors))
    return isUsageLimit(r as { result?: unknown; errors?: unknown }, limit?.hit) || /usage limit/.test(errors)
      ? MAIN_SDK_ERROR_LINE.usage(limit?.hit, limit?.nowMs ?? 0, limit?.zone)
      : MAIN_SDK_ERROR_LINE.rate
  if (r.api_error_status === 529 || /overload/.test(errors)) return MAIN_SDK_ERROR_LINE.servers
  if (reason === 'blocking_limit' || reason === 'prompt_too_long' || /prompt too long|context window/.test(errors))
    return MAIN_SDK_ERROR_LINE.too_big
  if (reason === 'budget_exhausted')
    return 'The main agent stopped: it used up its tokens for one turn. Send a message to carry on.'
  if (reason === 'malformed_tool_use_exhausted')
    return 'The main agent stopped: it kept getting a step wrong. Send a message to carry on.'
  if (reason === 'structured_output_retry_exhausted')
    return "The main agent couldn't put its answer in the form that was asked for."
  if (reason === 'tool_deferred_unavailable')
    return 'The main agent stopped: what it needed to finish a step is gone. Send a message to carry on.'
  if (reason === 'image_error') return MAIN_SDK_ERROR_LINE.image
  if (reason === 'turn_setup_failed') return "The main agent couldn't get started on this. Send a message to carry on."
  if (reason === 'rapid_refill_breaker') return MAIN_SDK_ERROR_LINE.too_big
  if (r.subtype !== 'success' || r.is_error || reason === 'api_error' || reason === 'model_error')
    return MAIN_SDK_ERROR_LINE.other('unknown')
}
