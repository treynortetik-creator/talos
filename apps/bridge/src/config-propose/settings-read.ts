// `settings_read`: what each setting the agent may propose is right now, and which settings cards still wait for the owner, so
// a session checks before it tells him a change is "pending" or "done" (it must not read the Talos home to find out). A thread's
// own session sees the global rows and its own thread only.
import {
  AGENT_PATH_FORMS,
  AGENT_RULES,
  type AgentConfigPath,
  type AgentSettingPath,
  ConfigCardPayload,
  readConfigPath,
  SETTINGS_TABLE,
} from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import { isPeerAddressCard } from '../peer/address-ask.ts'
import { isPermissionModeCard } from '../permission-mode.ts'
import { isSessionErrorCard } from '../router/session-error-cards.ts'
import { isUpdateResendCard } from '../router/update-resend.ts'
import { isRunNowCard } from '../schedules/run-card.ts'
import { isScreenAllowCard } from '../screen-consent.ts'

const MAX_VALUE = 120
const THREAD_FORM = /^threads\.<id>\.([\w.]+)$/

/**
 * A setting config.json has no value for (`readSettingValue` reads it as null). Not a null that means something: a row whose
 * `whenAbsent` is null reads it as "off" or "for good", and a thread field's null as "none" or "inherited".
 */
const isUnset = (path: string, value: unknown): boolean =>
  value === undefined ||
  (value === null && Object.hasOwn(AGENT_RULES, path) && AGENT_RULES[path as AgentSettingPath].whenAbsent !== null)

function show(path: string, value: unknown, scope?: string): string {
  if (path === 'default_thread' && scope !== undefined) return value === scope ? '"this thread"' : '"another thread"'
  if (isUnset(path, value)) return '(not set)'
  // the default is a placeholder, not a name the owner chose: the agent must not call them "You" (#2239)
  if (path === 'owner.display_name' && value === SETTINGS_TABLE[path].default) return '(not set)'
  if (path === 'theme') {
    if (typeof value === 'string' && value !== 'talos') return value
    return value && typeof value === 'object' && Object.keys(value).length ? '(custom theme)' : '(default)'
  }
  const j = JSON.stringify(value) ?? '(not set)'
  return j.length > MAX_VALUE ? `${j.slice(0, MAX_VALUE)}…` : j
}

export function settingsReadText(ctx: BridgeContext, scope?: string): string {
  ctx.config.refresh()
  const cfg = ctx.config.config
  const lines: string[] = []
  for (const form of AGENT_PATH_FORMS) {
    if (form.includes('<')) continue
    lines.push(`${form}: ${show(form, readConfigPath(cfg, form as AgentConfigPath), scope)}`)
  }
  const fields = AGENT_PATH_FORMS.flatMap((f) => THREAD_FORM.exec(f)?.[1] ?? [])
  for (const t of cfg.threads) {
    if (t.archived || (scope !== undefined && t.id !== scope)) continue
    for (const f of fields) {
      const path = `threads.${t.id}.${f}`
      lines.push(`${path}: ${show(path, readConfigPath(cfg, path as AgentConfigPath))}`)
    }
  }
  const pending = ctx.ledger
    .list('pending')
    .filter(
      (r) =>
        r.actor === 'bridge' &&
        r.binding.kind === 'config' &&
        !isScreenAllowCard(r.binding) &&
        !isPermissionModeCard(r.binding) &&
        !isRunNowCard(r.binding) &&
        !isUpdateResendCard(r.binding) &&
        !isSessionErrorCard(r.binding) &&
        !isPeerAddressCard(r.binding),
    )
    .filter((r) => scope === undefined || r.thread_id === scope)
  if (!pending.length) lines.push('Pending settings cards: none')
  for (const r of pending) {
    const p = ConfigCardPayload.safeParse(r.binding.payload)
    const mine = (path: string) => scope === undefined || !path.startsWith('threads.') || path.split('.')[1] === scope
    const paths = p.success
      ? p.data.changes.map((c) => (mine(c.path) ? c.path : "another thread's setting")).join(', ')
      : 'unreadable'
    lines.push(`Pending settings cards: ${r.id} (${paths}, expires ${r.expires_at})`)
  }
  return lines.join('\n')
}
