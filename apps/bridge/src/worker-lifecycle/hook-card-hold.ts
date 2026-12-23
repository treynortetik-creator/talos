// Whether the prompt on a thread's pane is already on a card its PermissionRequest hook raised (workers/<thread>/hook-card.json, written by the
// bridge: permission/hook-card-file.ts). The Mac's WorkerNotices keeps the same rule.
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import {
  DIALOG_FILE_MAX_BYTES,
  HOOK_CARD_FILE,
  HookCardFile,
  type HookCardKindT,
  hookCardHolds,
  parseDialogFile,
} from '@talos-app/protocol'
import { pidAlive } from '../permission/main-sdk-proof.ts'
import { readSmallFile } from '../small-file.ts'
import type { Prompt, PromptKind } from '../supervisor/dialog-reader.ts'
import { clean } from '../supervisor/screen.ts'
import { workerDir } from '../worker/files.ts'

const KIND: Record<PromptKind, HookCardKindT> = {
  bash_command: 'bash',
  file_create: 'file',
  file_edit: 'file',
  question: 'question',
  other: 'other',
}

/**
 * What the prompt on the pane asks. A question whose header a short pane cut off is still told by its footer (`Enter to select …`; a tool's ask
 * says `Esc to cancel …`), which a narrow pane may draw over up to three rows.
 */
export const promptHoldKind = (p: Pick<Prompt, 'kind' | 'region'>): HookCardKindT =>
  p.kind === 'other' && p.region.slice(-3).some((r) => clean(r).startsWith('Enter to select '))
    ? 'question'
    : KIND[p.kind]

/** Whether the pane draws a tool ask's footer (`Esc to cancel …`) in its last three rows: found the way the question footer is. */
export const toolFooterShown = (p: Pick<Prompt, 'region'>): boolean =>
  p.region.slice(-3).some((r) => clean(r).startsWith('Esc to cancel'))

/** Anything that is not a plain, fitting file of a bridge that is alive says no: the line then goes, as it did before. */
export function hookCardOpen(
  home: string,
  thread: string,
  prompt: Pick<Prompt, 'kind' | 'region'>,
  nowMs: number,
): boolean {
  // A prompt the supervisor cannot name (`other`) is held only if it is a tool's ask: an autocompact or renderer offer, an account confirm or a
  // theme choice is no ask of the open Bash or file card, and its line must come.
  if (prompt.kind === 'other' && promptHoldKind(prompt) === 'other' && !toolFooterShown(prompt)) return false
  const dir = workerDir(home, thread)
  for (const d of [join(home, 'workers'), dir])
    if (lstatSync(d, { throwIfNoEntry: false })?.isDirectory() !== true) return false
  const f = readSmallFile(join(dir, HOOK_CARD_FILE), DIALOG_FILE_MAX_BYTES)
  const file = f.kind === 'data' ? parseDialogFile(HookCardFile, f.text) : null
  return (
    file !== null &&
    file.thread_id === thread &&
    hookCardHolds(file, promptHoldKind(prompt), nowMs) &&
    pidAlive(file.pid)
  )
}
