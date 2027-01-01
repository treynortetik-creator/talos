// Settings -> About -> Open-source licenses: THIRD_PARTY_NOTICES.md, read from the app itself. The file is a build-time import (no
// fetch, so it works offline) in a chunk of its own, which loads when this row is shown, not with the settings screen.
import { useEffect, useState } from 'react'
import { Button, Dialog, DialogContent, DialogDescription, DialogTitle } from '../../ui/index.ts'

export type NoticeSection = { title: string; body: string }

/** The notices file as sections (its `#` and `##` headings), and how many licence texts (`###`) it carries. Every line is kept. */
export function parseNotices(text: string): { sections: NoticeSection[]; licenseCount: number } {
  const sections: NoticeSection[] = []
  let licenseCount = 0
  let fence = false
  for (const line of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence
    const h = fence ? null : /^#{1,2} (.+)$/.exec(line)
    if (h) {
      sections.push({ title: (h[1] ?? '').trim(), body: '' })
      // the file's own title reads as the first section's heading, the text under it as its body
      if (/^# /.test(line)) sections[sections.length - 1]!.title = 'Third-party notices'
      continue
    }
    if (!fence && /^### /.test(line)) licenseCount++
    const last = sections[sections.length - 1]
    if (last) last.body += `${line}\n`
  }
  return { sections, licenseCount }
}

type Loaded = ReturnType<typeof parseNotices>

export function OpenSourceLicenses() {
  const [notices, setNotices] = useState<Loaded | null>(null)
  const [failed, setFailed] = useState(false)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    let live = true
    import('../../../../../THIRD_PARTY_NOTICES.md?raw')
      .then((m) => live && setNotices(parseNotices(m.default)))
      .catch(() => live && setFailed(true))
    return () => {
      live = false
    }
  }, [])
  const n = notices?.licenseCount ?? 0
  return (
    <div className="flex flex-col gap-2" data-testid="open-source-licenses">
      <h3 className="m-0 text-base font-medium">Open-source licenses</h3>
      <p className="m-0 text-sm text-text-2">
        {failed
          ? 'The notices could not be loaded.'
          : notices
            ? `${n} license ${n === 1 ? 'text' : 'texts'} for the software Talos is built on, kept in this app so you can read them offline.`
            : 'Loading…'}
      </p>
      <div>
        <Button id="open-source-licenses" variant="ghost" disabled={!notices} onClick={() => setOpen(true)}>
          Open-source licenses
        </Button>
      </div>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[85vh] overflow-y-auto">
          <DialogTitle>Open-source licenses</DialogTitle>
          <DialogDescription>Notices for the third-party software shipped with Talos.</DialogDescription>
          <div className="mt-3 flex flex-col gap-2">
            {notices?.sections.map((s) => (
              <details key={s.title} className="rounded-button border border-line px-3 py-2">
                <summary className="cursor-pointer text-sm font-medium">{s.title}</summary>
                <pre className="mt-2 whitespace-pre-wrap break-words font-mono text-xs text-text-2">{s.body}</pre>
              </details>
            ))}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
