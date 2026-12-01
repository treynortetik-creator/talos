// The one list of characters that make text render differently from its bytes. A leaf file, so any module may use it.

/**
 * Characters that make text render differently from its bytes: C0/C1 controls (the relay folds whitespace, so even a
 * newline means unsanitized text), bidi embeddings, overrides and isolates, zero-width and other invisible format
 * characters, variation selectors, and Unicode tag characters. `tool_name` is not sanitized by Claude Code at all.
 * Beyond the listed ones it takes every Default_Ignorable_Code_Point, every format (Cf), unassigned (Cn), private-use (Co) and
 * surrogate (Cs) code point, the object replacement character, and any run of more than three combining marks: an unlisted
 * invisible code point is exactly what a padded command hides behind. The app's `revealHidden` is built from this source.
 */
export const INVISIBLE_OR_BIDI =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
  // biome-ignore lint/suspicious/noMisleadingCharacterClass: single code points on purpose, combining marks included
  /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u0334-\u0338\u0600-\u0604\u061c\u070f\u0890\u0891\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2028\u2029\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}]|[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cn}\p{Co}\p{Cs}\uFFFC]|\p{M}{4,}/u
