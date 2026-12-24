// Where the invite page's "Download Talos for Mac" leads: the disk image of the newest release. Its file name carries the version, so the
// release feed is asked which one that is. Nothing about the visitor or the invite goes into that question or into the address.

const RELEASES = 'https://github.com/treynortetik-creator/talos/releases'
/** The page that lists the release's files: where the button leads when the feed cannot be read. */
export const MAC_RELEASES_PAGE = `${RELEASES}/latest`
const KEEP_MS = 10 * 60_000
const KEEP_FAILED_MS = 60_000

/** The disk image a release feed (latest.json) stands for, or null. Built here from a plain version: never an address out of the feed. */
export function macDiskImage(feed: unknown): string | null {
  const version = (feed as { version?: unknown } | null)?.version
  if (typeof version !== 'string' || !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(version)) return null
  return `${RELEASES}/download/mac-v${version}/Talos-${version}-universal.dmg`
}

async function ask(): Promise<string | null> {
  try {
    const res = await fetch(`${RELEASES}/latest/download/latest.json`, { signal: AbortSignal.timeout(5_000) })
    return res.ok ? macDiskImage(await res.json()) : null
  } catch {
    return null
  }
}

let kept: { url: Promise<string | null>; until: number } | null = null

/** One question at a time, its answer kept for a while: however often the button is pressed, the feed is hardly asked. */
export async function macDownloadUrl(now = Date.now()): Promise<string> {
  if (!kept || now >= kept.until) {
    const mine = { url: ask(), until: now + KEEP_MS }
    kept = mine
    void mine.url.then((url) => {
      if (!url) mine.until = now + KEEP_FAILED_MS
    })
  }
  return (await kept.url) ?? MAC_RELEASES_PAGE
}
