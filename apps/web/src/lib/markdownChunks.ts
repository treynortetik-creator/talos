// Adapted from t3code packages/shared/src/markdownChunks.ts, commit a22a4f9b.
// MIT, Copyright (c) 2026 T3 Tools Inc. Licence text: THIRD_PARTY_NOTICES.md.
// Changes: reformatted for Biome (single quotes, no semicolons); the two interfaces are no longer exported (nothing imports
// them by name). Ours: the scan is restructured, and withMarkdownDefinitions adds the link definitions: at the top of every
// piece after the first, and for the first piece at its end, or before a fence or display math it opens and has not closed.
// About one screen of rendered Markdown; parsing costs up to ~40 ms per KB with tables and math.
const CHUNK_TARGET_CHARS = 4 * 1024
// A chunk past this (one huge fence or HTML block) is too slow to parse at once; show source.
export const LARGE_MARKDOWN_CHUNK_MAX_CHARS = 128 * 1024
// A backtick fence's info string cannot contain a backtick, so "```a``` is inline" is a code span.
const FENCE_OPEN = /^ {0,3}(`{3,}(?![^`\n]*`)|~{3,})/
const ATX_HEADING = /^#{1,6}(?:[ \t]|\r?$)/
// A thematic break, or a "---" setext underline; no paragraph stays open after either. A lone
// "===" is paragraph text unless it underlines one, so it is left out.
const THEMATIC_BREAK = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})\r?$/
// A column-0 paragraph, quote or table after a blank line closes any open list, quote or table.
const BLOCK_START = /^[\p{L}\p{N}`[!|>]/u
const ORDERED_ITEM = /^\d{1,9}[.)](?:[ \t]|\r?$)/
// CommonMark HTML blocks of types 1-5 and display math run past blank lines until their closer.
const SPANNING_BLOCKS: ReadonlyArray<readonly [open: RegExp, close: RegExp]> = [
  [/^ {0,3}<(?:script|pre|style|textarea)(?=[\s>]|$)/i, /<\/(?:script|pre|style|textarea)>/i],
  // "<!-->" and "<!--->" close themselves, so the closer is searched from just after "<!".
  [/^ {0,3}<!(?=--)/, /-->/],
  [/^ {0,3}<\?/, /\?>/],
  [/^ {0,3}<!\[CDATA\[/, /\]\]>/],
  [/^ {0,3}<![A-Za-z]/, />/],
  [/^ {0,3}\$\$/, /\$\$/],
]

// A tag name, not an autolink such as <https://example.com>.
const HTML_BLOCK_START = /^ {0,3}<\/?[A-Za-z][A-Za-z0-9-]*(?=[\s/>]|$)/
const closesAtBlankLine = (next: string) => next.trim() === ''

// A <details> or <table> wraps the Markdown between its tags, across the blank lines that end
// each HTML block, so a cut waits until the ones an HTML block opened are closed.
const WRAPPER_TAG = /<(\/?)(?:details|table)(?=[\s/>]|$)/gi
// An end tag that never comes, or back-to-back wrappers, must not make one huge piece.
const WRAPPED_MAX_CHARS = 32 * 1024

function withoutComments(line: string): string {
  let kept = ''
  let at = 0
  for (let open = line.indexOf('<!--'); open !== -1; open = line.indexOf('<!--', at)) {
    const close = line.indexOf('-->', open + 4)
    if (close === -1) break
    kept += line.slice(at, open)
    at = close + 3
  }
  return kept + line.slice(at)
}

function openedWrappers(line: string): number {
  let opened = 0
  for (const [, closing] of withoutComments(line).matchAll(WRAPPER_TAG)) {
    opened += closing ? -1 : 1
  }
  return opened
}

/** Returns how to recognize the end of a block that `line` opens, or null for none. */
function blockCloser(line: string): ((line: string) => boolean) | null {
  const fence = FENCE_OPEN.exec(line)?.[1]
  if (fence) {
    return (next) => {
      const closer = FENCE_OPEN.exec(next)?.[1]
      return (
        closer !== undefined &&
        closer[0] === fence[0] &&
        closer.length >= fence.length &&
        !next.trim().slice(closer.length)
      )
    }
  }
  for (const [open, close] of SPANNING_BLOCKS) {
    const opener = open.exec(line)?.[0]
    if (opener === undefined) continue
    return close.test(line.slice(opener.length)) ? null : (next) => close.test(next)
  }
  // Other HTML blocks (CommonMark types 6 and 7) run until a blank line.
  return HTML_BLOCK_START.test(line) ? closesAtBlankLine : null
}

interface MarkdownChunk {
  readonly text: string
  readonly lines: number
}

const FRONTMATTER_OPEN = /^\uFEFF?---[ \t]*\r?$/
const FRONTMATTER_CLOSE = /^(?:---|\.\.\.)[ \t]*\r?$/
// An opening rule with no closer is a thematic break, not frontmatter; stop waiting for one.
const FRONTMATTER_MAX_LINES = 1000

// A one-line link reference definition; footnotes are left alone so each piece does not grow
// a footnote section.
const LINK_DEFINITION =
  /^ {0,3}\[(?!\^)(?:[^\]\\]|\\.)+\]:[ \t]*(?:<[^<>\n]*>|[^\s<]\S*)(?:[ \t]+(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^()\\]|\\.)*\)))?[ \t]*\r?$/
// Every line LINK_DEFINITION accepts starts like this; a text with no such line has no definitions.
const MAY_DEFINE = /^ {0,3}\[(?!\^)[^\n]*\]:/m
// Definitions past this are not repeated into every piece; their parse cost would outweigh links.
const SHARED_DEFINITIONS_MAX_CHARS = 16 * 1024

interface SplitMarkdown {
  readonly chunks: readonly MarkdownChunk[]
  readonly definitions: string
}

/**
 * Cuts Markdown into pieces of roughly `targetChars`, only at column-0 headings or paragraphs
 * that start a new top-level block. Leading frontmatter stays in the first piece. Link
 * definitions are collected so every piece can resolve them; footnotes resolve only inside their
 * own piece, and duplicate heading slugs restart per piece.
 */
export function splitMarkdown(text: string, targetChars = CHUNK_TARGET_CHARS): SplitMarkdown {
  return scanMarkdown(text, targetChars, false)
}

// One scan serves both callers. With `definitionsOnly` it keeps the same fence, frontmatter and HTML-block tracking (so the same lines
// count as definitions) but builds no pieces: the cut rules are never met, so the line buffer, character count and wrapper tracking
// that only the cuts read are skipped.
function scanMarkdown(text: string, targetChars: number, definitionsOnly: boolean): SplitMarkdown {
  const chunks: MarkdownChunk[] = []
  const definitions: string[] = []
  let lines: string[] = []
  let first = true
  let chars = 0
  let closes: ((line: string) => boolean) | null = null
  let afterBlankLine = false
  let afterDefinition = false
  let afterHeading = false
  let openedFence = false
  let definitionChars = 0
  let openWrappers = 0
  let heldCut = 0
  const flush = () => {
    chunks.push({ text: lines.join('\n'), lines: lines.length })
    lines = []
    chars = 0
    heldCut = 0
  }
  for (const line of text.split('\n')) {
    // Collecting only: a blank line, or one starting with a letter or digit, opens no block, is no heading and no definition, and
    // closes nothing (outside a block). Most lines of a big text are these, so they only set the three flags the next line reads.
    if (definitionsOnly && closes === null && !first) {
      const c = line.length === 0 ? 0 : line.charCodeAt(0)
      if (c === 0 || (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)) {
        afterBlankLine = c === 0
        afterDefinition = false
        afterHeading = false
        openedFence = false
        continue
      }
    }
    if (closes !== null) {
      if (closes(line)) closes = null
    } else if (first && FRONTMATTER_OPEN.test(line)) {
      let seen = 0
      closes = (next) => FRONTMATTER_CLOSE.test(next) || ++seen >= FRONTMATTER_MAX_LINES
    } else {
      if (chars >= WRAPPED_MAX_CHARS) openWrappers = 0
      const cutPoint =
        !definitionsOnly &&
        chars >= targetChars &&
        (ATX_HEADING.test(line) || (afterBlankLine && BLOCK_START.test(line) && !ORDERED_ITEM.test(line)))
      if (cutPoint && openWrappers === 0) flush()
      else if (cutPoint) heldCut = lines.length
      closes = blockCloser(line)
      // An indented fence may sit in a list item, which this does not track.
      openedFence = /^[`~]/.test(line) && FENCE_OPEN.test(line)
      // A definition cannot interrupt a paragraph, so it follows a blank line, a heading,
      // a closing code fence or another definition.
      const definition: boolean =
        (first || afterBlankLine || afterDefinition || afterHeading) && LINK_DEFINITION.test(line)
      afterDefinition = definition
      if (definition && definitionChars + line.length < SHARED_DEFINITIONS_MAX_CHARS) {
        definitions.push(line.trim())
        definitionChars += line.length + 1
      }
    }
    first = false
    if (!definitionsOnly) {
      if (closes === closesAtBlankLine) openWrappers = Math.max(0, openWrappers + openedWrappers(line))
      lines.push(line)
      chars += line.length + 1
    }
    // A piece too large to render goes back to the last cut a wrapper held.
    if (!definitionsOnly && heldCut > 0 && chars - 1 > LARGE_MARKDOWN_CHUNK_MAX_CHARS) {
      const rest = lines.splice(heldCut)
      flush()
      lines = rest
      chars = rest.reduce((sum, kept) => sum + kept.length + 1, 0)
      openWrappers = 0
    }
    afterBlankLine = line.trim() === ''
    afterHeading = closes === null && (openedFence || ATX_HEADING.test(line) || THEMATIC_BREAK.test(line))
  }
  if (!definitionsOnly) flush()
  return { chunks, definitions: definitions.join('\n') }
}

/**
 * The link definitions of a whole text, as splitMarkdown collects them (so a definition inside a fence or an HTML block is not one,
 * and the first of two with one label comes first). For a caller that cuts the text its own way and still wants every piece to
 * resolve them; call it once per text, not once per piece.
 */
export function markdownDefinitions(text: string): string {
  // Most big texts have none: one pass of a regex looser than LINK_DEFINITION (any "[label]:" at the start of a line, an escaped "]"
  // included) says so without splitting the text into lines.
  if (!MAY_DEFINE.test(text)) return ''
  return scanMarkdown(text, Number.POSITIVE_INFINITY, true).definitions
}

/**
 * Adds the shared link definitions to a piece, leaving its own offsets unchanged. CommonMark keeps the first definition of a label, so
 * a piece after the first (`index` > 0) gets them before its own text: its own redefinition of a label cannot beat the document's
 * earlier one. The first piece only appends; its own definitions already come first in the document, and frontmatter must stay on top.
 */
export function withMarkdownDefinitions(text: string, definitions: string, index = 0): string {
  if (!definitions) return text
  // The piece's first line cannot join the definitions: a blank line sits between, and a definition is one line.
  if (index > 0) return `${definitions}\n\n${text}`
  // A piece that ends inside a fence or display math a growing reply is still writing would take the definitions as that block's own
  // text: they go just before the block instead, so links above it in the piece keep theirs. Other blocks that stay open (a <pre>, a
  // comment) are plain text here (no raw HTML), so a cut before them would split their paragraph: the definitions go last.
  const open = openCodeBlockStart(text)
  if (open === null) return `${text}\n\n${definitions}`
  const lines = text.split('\n')
  const before = lines.slice(0, open).join('\n').replace(/\n+$/, '')
  return `${before ? `${before}\n\n` : ''}${definitions}\n\n${lines.slice(open).join('\n')}`
}

/** The line where `text` opens a fence or display math it does not close, or null when it ends outside any (or inside another kind). */
function openCodeBlockStart(text: string): number | null {
  let close: ((line: string) => boolean) | null = null
  let start = 0
  let code = false
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string
    if (close) {
      if (close(line)) close = null
      continue
    }
    close = blockCloser(line)
    if (close) {
      start = i
      code = FENCE_OPEN.test(line) || /^ {0,3}\$\$/.test(line)
    }
  }
  // An HTML block that ends at a blank line is closed by the blank line the definitions come after.
  return close !== null && close !== closesAtBlankLine && code ? start : null
}
