// Ported from t3code apps/server/src/provider/userInputAttachments.ts, commit 8d3a6afe41bdfa274cd7a3bd93cf470871b3fdb2, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// The photos and files of a question's answer (permission/question.ts). The agent's answer is only text, so each file is named in it with the
// place on this Mac it was saved to. A file that did not arrive is said in its place, to the agent and to the owner, as for a message's file.
import type { AttachmentRefT } from '@talos-app/protocol'
import { attachmentDropNote } from '../attachment-retry.ts'
import type { BridgeContext } from '../context.ts'
import { shownName } from '../notify.ts'
import { copyToInbox } from '../worker/inbox.ts'

/** What follows the owner's words, and how many of the files arrived. */
export type AnswerFiles = { lines: string; sent: number }

// the name is the only text here the Mac did not make: one line, and no quote or backslash that could end it early
const quoted = (name: string) =>
  JSON.stringify(shownName(name.replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ').replace(/["\\]/g, "'")))

export async function questionFiles(
  ctx: BridgeContext,
  refs: AttachmentRefT[],
  to: { thread: string; own: boolean },
): Promise<AnswerFiles> {
  const lines: string[] = []
  let sent = 0
  const inbox = { root: ctx.paths.inbox, thread: to.thread }
  for (const ref of refs) {
    try {
      let { path } = await ctx.media.download(ref)
      if (to.own) path = copyToInbox({ ...inbox, mediaDir: ctx.paths.media, source: path })
      lines.push(`Attached ${ref.kind === 'image' ? 'image' : 'file'} ${quoted(ref.name)}: ${JSON.stringify(path)}`)
      sent++
    } catch (e) {
      lines.push(attachmentDropNote(ctx, ref, e, to.thread))
    }
  }
  // no clean-up here: the regular one (bridge-upkeep.ts) knows which files other messages still need
  return { lines: lines.join('\n'), sent }
}
