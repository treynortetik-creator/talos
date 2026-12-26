// The strip above a code block: the language at the left, Wrap and Copy at the right. A block that can be run has Run
// in place of Wrap (RunButton.tsx); on others Wrap hides while every line fits (scrollFade.ts). Plain DOM, because the block's HTML
// comes from the sanitizer, which keeps no buttons.

// On touch each button fills the strip's 44 px and drops its border, so two tall boxes do not crowd the code.
export const STRIP_BUTTON =
  'min-h-8 min-w-11 shrink-0 cursor-pointer whitespace-nowrap rounded-button border border-line bg-surface px-2 text-xs text-text-2 pointer-coarse:min-h-11 pointer-coarse:border-transparent'

/** The language a block was tagged with ("ts", "bash"), or '' for none, or for a tag that is not a plain word. */
export function codeLang(pre: Element): string {
  const cls = Array.from(pre.querySelector(':scope > code')?.classList ?? []).find((c) => c.startsWith('language-'))
  const lang = cls?.slice('language-'.length) ?? ''
  return /^[\w+#.-]{1,32}$/.test(lang) ? lang : ''
}

function button(attr: string, label: string, text: string): HTMLButtonElement {
  const b = document.createElement('button')
  b.type = 'button'
  b.setAttribute(attr, '')
  b.setAttribute('aria-label', label)
  b.textContent = text
  b.className = STRIP_BUTTON
  return b
}

export function codeStrip(lang: string, wrapped: boolean): HTMLElement {
  const strip = document.createElement('div')
  strip.setAttribute('data-code-strip', '')
  strip.className = 'absolute inset-x-0 top-0 flex h-11 select-none items-center gap-2 pr-1 pl-(--space-3)'
  const name = document.createElement('span')
  name.setAttribute('data-code-lang', '')
  name.className = 'min-w-0 flex-1 truncate text-xs text-text-2'
  name.textContent = lang
  const wrap = button('data-wrap-code', 'Wrap long lines', 'Wrap')
  wrap.setAttribute('aria-pressed', String(wrapped))
  strip.append(name, wrap, button('data-copy-code', 'Copy code', 'Copy'))
  return strip
}
