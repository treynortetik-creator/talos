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
export function modelSwitchNotes(value: string): { reread: string; default_note: string; credits?: string } {
  return {
    reread: 'Switching re-reads the whole conversation: the next turn is slower and uses more of your limits.',
    default_note: 'Also becomes the default for new sessions.',
    ...(CREDIT_MODELS.test(value)
      ? { credits: 'May use usage credits. The consent prompt appears only at the Mac.' }
      : {}),
  }
}

/** Effort changes keep the cache without asking only on these models (prompt-caching docs); anything else may ask. */
export function effortKeepsCache(modelId: string | undefined): boolean {
  return typeof modelId === 'string' && /^claude-((opus|sonnet|haiku)-5-5|fable-5-1)(?![0-9])/.test(modelId)
}
export const EFFORT_MAY_ASK_NOTE = 'May ask at the Mac'
export const THINKING_NOTE = 'This model always thinks; effort sets how much.'
