// What the agent reads of an integration event, and whether it is all of it (#2063). The integration cuts a long text and ends it
// with a "message cut" line; the wrapper then cleans the text, which can make it longer, and caps it again. So that line is taken
// off the text here and handed back as `note`, which `wrapExternal` puts after the cleaned text.
import { BODY_MAX_CHARS, bodyCutLine, cleanExternal, sanitizeExternal } from '@talos-app/protocol'

type Parts = {
  summary: string
  body?: string | undefined
  body_info?: { full_at: string; cut_at?: number | undefined } | undefined
}

/** `text` goes in the wrapper with a cap of BODY_MAX_CHARS; `note` is there only when the agent will not see the whole message. */
export function eventText(e: Parts): { text: string; note?: string } {
  const info = e.body_info
  let text = e.body ?? e.summary
  if (info?.cut_at !== undefined) {
    const line = `\n${bodyCutLine(info.cut_at, info.full_at)}`
    if (text.endsWith(line)) text = text.slice(0, -line.length)
  }
  // the same cleaning and cap the text gets in the wrapper, so its answer is about what the agent reads
  const capped = cleanExternal(text, BODY_MAX_CHARS).cut
  const cutAt = capped ? BODY_MAX_CHARS : info?.cut_at
  if (cutAt === undefined) return { text }
  // cleaned and capped on its own first, so a long place name loses its end and never the line's
  const fullAt = sanitizeExternal(info?.full_at ?? 'the source', 300).replace(/\s+/g, ' ')
  return { text, note: bodyCutLine(cutAt, fullAt) }
}
