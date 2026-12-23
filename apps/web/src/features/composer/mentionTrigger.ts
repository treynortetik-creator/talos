// Ported from t3code packages/shared/src/composerTrigger.ts, commit b5f6e1c8d40b9361d9fc890f48066ac1fd64b8f0, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// (the `@` trigger and replaceTextRange; the trailing-space rule is from apps/web/src/composer-logic.ts, the same commit).

export type MentionTrigger = { query: string; rangeStart: number; rangeEnd: number }

// A mention also starts right after full-width punctuation, as in `请看，@src`.
const SCRIPT_PUNCTUATION = String.raw`(?=[\u3000-\u303f\uff00-\uffef\u060c\u061b\u061f\u06d4])[\p{P}\p{S}]`
const TRIGGER = new RegExp(String.raw`(?:^|(?<=${SCRIPT_PUNCTUATION}))@((?:(?!${SCRIPT_PUNCTUATION}@)\S)*)$`, 'u')

/** The `@word` that ends at the caret, or null. */
export function detectMention(text: string, caret: number): MentionTrigger | null {
  const cursor = Math.max(0, Math.min(text.length, caret))
  let start = cursor
  while (start > 0 && !/\s/.test(text[start - 1] as string)) start--
  const match = TRIGGER.exec(text.slice(start, cursor))
  return match ? { query: match[1] ?? '', rangeStart: start + match.index, rangeEnd: cursor } : null
}

/** `text` with the trigger replaced; a replacement that ends in a space takes the one already there. */
export function replaceMention(
  text: string,
  at: Pick<MentionTrigger, 'rangeStart' | 'rangeEnd'>,
  replacement: string,
): { text: string; cursor: number } {
  const end = replacement.endsWith(' ') && text[at.rangeEnd] === ' ' ? at.rangeEnd + 1 : at.rangeEnd
  return {
    text: `${text.slice(0, at.rangeStart)}${replacement}${text.slice(end)}`,
    cursor: at.rangeStart + replacement.length,
  }
}
