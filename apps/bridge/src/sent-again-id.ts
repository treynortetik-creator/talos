// A message sent again (Retry, Ask again, Send again) is queued under its own id, `<id>~retry~<record>` or `<id>~again`. Everything outside this
// bridge knows only the owner's ORIGINAL id: the phone (its receipts) and the wake file, which refuses any other shape.

/** The id of the message this one is a copy of, or its own id when it is no copy. */
export const originalId = (id: string): string => id.replace(/~(?:retry~.*|again)$/, '')
