// Model and effort wording the session pickers share (docs/CLAUDE-CODE.md C4.4). session.ts re-exports all of it.

/** The short names the engine's own model row lists. Anything else in the picker list is a full model id the owner typed. */
const MODEL_ALIAS = /^(default|best|opusplan|opus|sonnet|haiku|fable)(\[[^\]]*\])?$/

/**
 * The picker list: the configured models. An alias is narrowed to the `/config` model row's options when the engine shows
 * them (that row only ever lists aliases). A model id the owner typed is never narrowed away: the row cannot know about it,
 * and the owner chose it.
 */
export function effectiveModelList(configured: readonly string[], rowOptions: readonly string[] | undefined): string[] {
  return rowOptions === undefined
    ? [...configured]
    : configured.filter((m) => !MODEL_ALIAS.test(m) || rowOptions.includes(m))
}

const CREDIT_MODELS = /^(best|fable)(\[|$)|^claude-fable-/
/** Whether switching to this model may use usage credits (the consent prompt appears only at the Mac). */
export const modelUsesCredits = (value: string): boolean => CREDIT_MODELS.test(value)

/** Effort changes keep the cache without asking only on these models (prompt-caching docs); anything else may ask. */
export function effortKeepsCache(modelId: string | undefined): boolean {
  return typeof modelId === 'string' && /^claude-((opus|sonnet|haiku)-5-5|fable-5-1)(?![0-9])/.test(modelId)
}
export const EFFORT_MAY_ASK_NOTE = 'May ask at the Mac'

export const titleCase = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

/** `opus` is "Opus", `opus[1m]` "Opus (1M)", `claude-sonnet-5-5-20260901` "Sonnet 5.5"; a name of another shape stays as it is. */
export function modelDisplayName(value: string): string {
  const [, base = value, size] = /^([^[\]]+)(?:\[([^\]]+)\])?$/.exec(value) ?? []
  const id = /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(base)
  const name = id ? `${titleCase(id[1] as string)} ${id[2]}${id[3] ? `.${id[3]}` : ''}` : base
  const words = id || base.startsWith('claude-') ? name : titleCase(name)
  return size ? `${words} (${size.toUpperCase()})` : words
}
