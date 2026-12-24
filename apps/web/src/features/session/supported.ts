// What the Claude Code installed on the Mac cannot run, for the lists of the model row: such a row stays, greyed out, with a few words.
// It judges only what the reported list (`supported_models`) makes certain. No list, a name of another shape ("opusplan", a gateway's
// own), a kind of model the list has none of, or an older model the list leaves out: nothing is greyed.
import type { SessionInventoryT } from '@talos-app/protocol'

export type Supported = NonNullable<SessionInventoryT['supported_models']>

type Lists = { inventory: SessionInventoryT | undefined; threadInventories: Record<string, SessionInventoryT> }

/** The list of `lead`'s own agent, else the main agent's, else any thread's: every session on the Mac runs the same installed Claude Code. */
export const supportedList = (s: Lists, lead?: string): Supported | undefined =>
  (lead ? s.threadInventories[lead]?.supported_models : undefined) ??
  s.inventory?.supported_models ??
  Object.values(s.threadInventories).find((inv) => inv.supported_models)?.supported_models

const NEWER = 'Needs a newer Claude'
const OTHER_MODEL = 'Not with this model'

/** `opus[1m]` is `opus`: the size of the context is no other model. */
const base = (value: string) => value.replace(/\[[^\]]*\]$/, '').toLowerCase()

/** The family of a model's id, short name or display name, and its version as one number where it says one ("Opus 5.5" is 505). */
function parse(name: string): { family: string; version?: number } | undefined {
  const m = /^(?:claude-)?(opus|sonnet|haiku|fable)(?:[- ](\d{1,2})(?:[-.](\d{1,2}))?(?:-\d{8})?)?(?: \(.*\))?$/i.exec(
    base(name),
  )
  if (!m?.[1]) return undefined
  return { family: m[1], ...(m[2] ? { version: Number(m[2]) * 100 + Number(m[3] ?? 0) } : {}) }
}

const listed = (row: Supported[number]) => {
  const id = parse(row.value)
  // a short name ("opus") says its version only in the name shown for it ("Opus 5.5")
  return id?.version === undefined ? (parse(row.label) ?? id) : id
}

/** Why this model cannot be picked, or undefined when it can or nobody can say. */
export function modelBlock(value: string, list: Supported | undefined): string | undefined {
  const want = parse(value)
  if (!list?.length || !want || list.some((m) => base(m.value) === base(value))) return undefined
  const family = list.map(listed).filter((m) => m?.family === want.family)
  // a kind the list has no model of at all is not "too new": nothing is certain, so nothing is greyed
  if (family.length === 0) return undefined
  const { version } = want
  // an older one than the newest listed may still run: only a newer one is certain
  return version !== undefined && family.every((m) => m?.version !== undefined && m.version < version)
    ? NEWER
    : undefined
}

/** Why this level cannot be picked with the model in use (`model`), or undefined when it can or nobody can say. */
export function effortBlock(level: string, model: string | undefined, list: Supported | undefined): string | undefined {
  // an older Claude Code lists models without their levels: that is "not known", not "none"
  if (!list?.some((m) => m.efforts.length > 0) || level === '' || level === 'auto') return undefined
  if (!list.some((m) => m.efforts.includes(level))) return NEWER
  if (!model) return undefined
  const version = parse(model)?.version
  const row =
    list.find((m) => base(m.value) === base(model)) ??
    (version === undefined
      ? undefined
      : list.find((m) => listed(m)?.family === parse(model)?.family && listed(m)?.version === version))
  return row && !row.efforts.includes(level) ? OTHER_MODEL : undefined
}
