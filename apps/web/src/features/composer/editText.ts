// One editing command keeps the whole replacement together for Undo, including a line break and its list marker.
export function replaceSelection(ta: HTMLTextAreaElement, words: string) {
  const doc = ta.ownerDocument
  try {
    if (doc.activeElement === ta && doc.execCommand(words ? 'insertText' : 'delete', false, words)) return
  } catch {
    // The browser has no editing command for this box.
  }
  ta.setRangeText(words, ta.selectionStart, ta.selectionEnd, 'end')
}
