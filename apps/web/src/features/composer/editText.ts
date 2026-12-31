// One editing command keeps the whole replacement together for Undo, including a line break and its list marker.
// Safari announces that line break as a Return of its own, in the middle of the command: `replacing` tells it from the owner's.
export let replacing = false
export function replaceSelection(ta: HTMLTextAreaElement, words: string) {
  const doc = ta.ownerDocument
  replacing = true
  try {
    if (doc.activeElement === ta && doc.execCommand(words ? 'insertText' : 'delete', false, words)) return
  } catch {
    // The browser has no editing command for this box.
  } finally {
    replacing = false
  }
  ta.setRangeText(words, ta.selectionStart, ta.selectionEnd, 'end')
}
