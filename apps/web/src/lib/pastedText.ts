// Text copied through Notes, Messages or a chat arrives wrapped in curly quotes, with spaces, a non-breaking space or a
// zero-width character at either end. Link and path boxes clean it the same way before they check it.

// straight, curly, low and angle quotes, backticks, and the angle brackets a chat adds around a link; the spaces and invisible marks
const EDGE = /^[\s​-‍⁠﻿"'`‘’‚‛“”„‟«»<>]+|[\s​-‍⁠﻿"'`‘’‚‛“”„‟«»<>]+$/g

/** The pasted text without the quotes, brackets and spaces around it. Quotes inside the text stay. */
export function cleanPasted(input: string): string {
  return input.replace(EDGE, '')
}
