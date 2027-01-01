// Every import() of the built app goes through here (vite.config.ts puts it in the place of Vite's own helper). WebKit keeps a
// failed import() for as long as the page lives and never asks again, so nothing is imported before all its files have come.
// Links bring them: import() uses those bytes. A link that failed is stuck the same way, but a plain fetch asks again.
// Catch a failed part with .catch() or await: the build moves a .then() right after import() into `load` below, and a second
// argument of it never hears of a file that did not come.
import { isChunkError, PartNotLoaded } from '../ui/chunkError.ts'
import { checkServerVersion, useAppUpdate } from './appUpdate.ts'

const addressOf = (e: Element) => (e as HTMLLinkElement).href || (e as HTMLScriptElement).src
/** Files this page runs already: what its start named, and those of every part imported since. */
const here = new Set(
  [...document.querySelectorAll('link[rel=modulepreload], link[rel=stylesheet], script[src]')].map(addressOf),
)
const coming = new Map<string, Promise<void>>()

const linkFailed = new Set<string>()

function link(href: string, rel: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const el = document.createElement('link')
    el.rel = rel
    if (rel !== 'stylesheet') el.as = 'script'
    el.crossOrigin = ''
    el.href = href
    el.onload = () => resolve()
    el.onerror = () => {
      el.remove()
      reject(new PartNotLoaded(href))
    }
    document.head.append(el)
  })
}

/** Something in between, a proxy, can answer with a page of its own: that is not the file. */
const isFile = (href: string, type: string) => (href.endsWith('.css') ? /css/ : /javascript/).test(type)

async function plainly(href: string): Promise<void> {
  const status = await fetch(href, { credentials: 'same-origin' })
    .then(async (res) => {
      await res.arrayBuffer() // to its end: a cut connection shows only there
      return res.ok && !isFile(href, res.headers.get('content-type') ?? '') ? 0 : res.status
    })
    .catch(() => 0)
  if (status === 200) return
  // Only a version of the server's own that differs from this page's makes a missing file an update.
  if (status === 404) await checkServerVersion({ force: true })
  if (status === 404 && useAppUpdate.getState().ready)
    throw new Error(`Failed to fetch dynamically imported module: ${href}`)
  throw new PartNotLoaded(href)
}

const scriptRel = document.createElement('link').relList?.supports?.('modulepreload') ? 'modulepreload' : 'preload'

async function fetchFile(href: string): Promise<void> {
  if (href.endsWith('.css'))
    return link(href, 'stylesheet').catch(async () => {
      await plainly(href)
      return link(href, 'stylesheet')
    })
  if (!linkFailed.has(href))
    try {
      return await link(href, scriptRel)
    } catch {
      linkFailed.add(href)
    }
  return plainly(href)
}

function bring(href: string): Promise<void> {
  let file = coming.get(href)
  if (!file) {
    file = fetchFile(href).finally(() => coming.delete(href))
    coming.set(href, file)
  }
  return file
}

/** `files`: the part's own file and all it needs, as the build wrote them down (names of the import map). */
export async function loadPart<T>(load: () => Promise<T>, files: string[] = []): Promise<T> {
  const wanted = files.map((f) => import.meta.resolve(`/${f}`)).filter((href) => !here.has(href))
  await Promise.all(wanted.map(bring))
  try {
    const part = await load()
    for (const href of wanted) here.add(href)
    return part
  } catch (error) {
    if (error instanceof Error && isChunkError(error)) throw new PartNotLoaded(error.message)
    throw error
  }
}
