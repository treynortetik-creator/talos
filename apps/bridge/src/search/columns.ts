// What goes in each FTS column for one message (docs/V2-FEATURES.md V3.1 table).
import { type MessageT, wellFormed } from '@talos-app/protocol'

export const SENTINEL_OPEN = ''
export const SENTINEL_CLOSE = ''
const SENTINELS = /[]/g

/** Sentinels already in the source are stripped, so highlight() output is unambiguous. */
export const clean = (s: string | undefined): string => wellFormed((s ?? '').replace(SENTINELS, ''))

export const namedAttachments = (m: MessageT) => (m.attachments ?? []).filter((a) => a && a.role !== 'voice_reply')

export type Columns = {
  text: string
  share: string
  transcript: string
  names: string
  share_names: string
  card: string
}

/**
 * - `text`: message text, including the owner's note on a signed share.
 * - `share`: the shared page's title, text and link.
 * - `transcript`: the voice note's transcript.
 * - `names`: attachment names, never a voice reply's. On a share they go to `share_names` instead: the shared page's
 *   files are page material, and owner-only search drops `share`, `share_names` and `share_files` together.
 * - `card`: card and hook rows' titles and summaries; an app row's label and tool name. An app row's inputs and tool
 *   result are never indexed (MCP Apps M4.8): they live in `m.app`, which only these two fields are read from.
 */
export function columnsOf(m: MessageT): Columns {
  const isCardish = m.kind === 'event' || m.kind === 'card' || m.author === 'hook'
  const app = m.kind === 'app' && m.app ? [m.app.label, m.app.tool].filter(Boolean).map(clean).join('\n') : ''
  const body = clean(m.text)
  const names = namedAttachments(m)
    .map((a) => clean(a.name))
    .join('\n')
  const share = m.share_content
    ? [m.share_content.title, m.share_content.text, m.share_content.url].filter(Boolean).map(clean).join('\n')
    : ''
  return {
    text: isCardish ? '' : body,
    share: isCardish ? '' : share,
    transcript: clean(m.transcript?.text),
    names: m.share_content ? '' : names,
    share_names: m.share_content ? names : '',
    card: isCardish ? body : app,
  }
}
