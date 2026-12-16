// A stand-in for the `react-style-singleton` package that Radix's modal dialogs (through react-remove-scroll-bar) use to put the
// "page cannot scroll while a sheet is open" rule on the page. The package adds a <style> element, which the app's policy
// (`style-src 'self'`, never 'unsafe-inline') blocks: every phone menu opened logged a violation (#852). Here the same rule goes
// into a constructed stylesheet, which that policy does not govern. A browser without constructed stylesheets gets the
// <style> element as before. vite.config.ts and the web test project alias the package name to this file; the API is the same.
import { useEffect } from 'react'

type Adopting = Document & { adoptedStyleSheets: CSSStyleSheet[] }

function canAdopt(doc: Document): doc is Adopting {
  return typeof CSSStyleSheet === 'function' && Array.isArray((doc as Adopting).adoptedStyleSheets)
}

/** Adds the rule when the first user asks for it and takes it off when the last one lets go. */
export function stylesheetSingleton() {
  let counter = 0
  let sheet: CSSStyleSheet | null = null
  let tag: HTMLStyleElement | null = null
  return {
    add(css: string) {
      if (counter++ > 0) return
      if (canAdopt(document)) {
        try {
          sheet = new CSSStyleSheet()
          sheet.replaceSync(css)
          document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]
          return
        } catch {
          sheet = null
        }
      }
      tag = document.createElement('style')
      tag.appendChild(document.createTextNode(css))
      document.head.appendChild(tag)
    },
    remove() {
      if (--counter > 0) return
      if (sheet && canAdopt(document)) {
        const mine = sheet
        document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== mine)
      }
      tag?.parentNode?.removeChild(tag)
      sheet = null
      tag = null
    },
  }
}

export function styleHookSingleton() {
  const s = stylesheetSingleton()
  return (styles: string, isDynamic?: boolean) => {
    // biome-ignore lint/correctness/useExhaustiveDependencies: as the package does, the rule is read once per mount
    useEffect(() => {
      s.add(styles)
      return () => s.remove()
    }, [styles && isDynamic])
  }
}

export function styleSingleton() {
  const useStyle = styleHookSingleton()
  return ({ styles, dynamic }: { styles: string; dynamic?: boolean }) => {
    useStyle(styles, dynamic)
    return null
  }
}
