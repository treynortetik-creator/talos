// Mention in chat: a file in the thread's folder becomes `@path` in the message box. The path is relative to the folder, so
// the agent finds it where it already works. A tap (or the m key) on a file row ends here; the row belongs to one thread's
// folder, so it can only mention into that thread's box. There is no drag: the folder and the chat are separate screens, so
// there is no window with both on it. (T3 Code does the same with file-tree rows, whose selected paths become composer
// mentions; the design is borrowed, no code.)

import { threadMentions, withoutMentions } from '@talos-app/protocol'

export const MENTION_TEXT = {
  action: 'Mention in chat',
  actionFor: (name: string) => `Mention ${name} in chat`,
  added: (names: string[]) => `Will add ${names.join(', ')} to the chat box when you open the chat.`,
  open: 'Open the chat',
} as const

/** The words that go in the box: `@path`, with the path in quotes when it has a space in it. The quote is the one the path
 * does not contain; a path with a space and both kinds cannot be quoted, so it goes in plain. A path that would read as a link to
 * one of `threads` (`Garden`, a name the agent may have given the file) goes in as code: a file never links a thread. */
export const mentionText = (path: string, threads: ReadonlyArray<{ id: string; name: string }> = []): string => {
  const text = pathText(path)
  if (!threadMentions(text, threads).length) return text
  const ticks = '`'.repeat(Math.max(0, ...(path.match(/`+/g) ?? []).map((run) => run.length)) + 1)
  const code = `${ticks}${path}${ticks}`
  return threadMentions(code, threads).length ? withoutMentions(text) : code
}
const pathText = (path: string): string => {
  if (!/\s/.test(path)) return `@${path}`
  if (!path.includes('"')) return `@"${path}"`
  if (!path.includes("'")) return `@'${path}'`
  return `@${path}`
}

/** The draft with the mention added after what is there, one space (or a line break, if the draft ends in one) between. */
export function addMention(draft: string, mention: string): string {
  if (draft === '' || /\s$/.test(draft)) return `${draft}${mention} `
  return `${draft} ${mention} `
}
