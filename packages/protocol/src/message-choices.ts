// Tap-to-answer choices on an agent message: the short answers the agent offers when its text ends in a question. The app draws
// them as buttons (plus "Other") and a tap sends the choice as the owner's own reply. A choice is plain text, never markup.
import { z } from 'zod'
import { INVISIBLE_OR_BIDI } from './invisible-chars.ts'

export const MESSAGE_CHOICES_MAX = 4
export const MESSAGE_CHOICE_MAX_CHARS = 80

/** The cleaned text of one choice (trimmed, one line, no hidden characters, 1 to 80 characters), or null when it is not that. */
export function cleanChoice(text: string): string | null {
  const t = text.trim()
  const n = [...t].length
  if (n < 1 || n > MESSAGE_CHOICE_MAX_CHARS) return null
  // the same hidden and direction-changing characters, controls and newlines that a dialog answer refuses
  return new RegExp(INVISIBLE_OR_BIDI.source, 'u').test(t) ? null : t
}

/** Why a list of choices is refused, in plain words, or null when it is fine as it stands (already clean, no repeats). */
export function choicesProblem(choices: readonly string[]): string | null {
  if (choices.length < 1 || choices.length > MESSAGE_CHOICES_MAX)
    return `choices must have 1 to ${MESSAGE_CHOICES_MAX} items`
  for (const c of choices) {
    if (cleanChoice(c) !== c) return `each choice must be one clean line of 1 to ${MESSAGE_CHOICE_MAX_CHARS} characters`
  }
  if (new Set(choices).size !== choices.length) return 'choices must not repeat'
  return null
}

/** The schema of `Message.choices`: a list that fails any rule is refused here, and the message reads it as absent. */
export const MessageChoices = z.array(z.string()).refine((c) => choicesProblem(c) === null, 'bad choices')
