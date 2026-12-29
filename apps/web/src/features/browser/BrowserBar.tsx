// The Browser panel's top: the title and Close, then back, forward, reload and the address bar, then the tabs. The address bar shows
// the page's own address until the owner edits it (16 px, so a phone does not zoom in); Enter sends `nav`. Nothing here is kept.
import { useState } from 'react'
import { Button } from '../../ui/button.tsx'
import { cn } from '../../ui/cn.ts'
import { IconBack, IconChevron, IconClose, IconPlus, IconReload } from '../../ui/icons.tsx'
import { addressToUrl } from './address.ts'
import type { BrowserEv, BrowserTab } from './types.ts'
import { BROWSER_WORDS } from './words.ts'

const ICON = 'min-w-11 px-0'

export function BrowserBar({
  title,
  status,
  url,
  tabs,
  act,
  embedded = false,
  pointing,
  hint,
  onPoint,
  onClose,
}: {
  title: string
  status: string
  url: string
  tabs: BrowserTab[]
  act(ev: BrowserEv): void
  /** In the pane column: the pane's title bar has the name and the Close. */
  embedded?: boolean
  pointing: boolean
  hint?: string
  onPoint?(): void
  onClose(): void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const [bad, setBad] = useState(false)
  const submit = () => {
    const r = addressToUrl(draft ?? '')
    if (!r.ok) return setBad(true)
    setBad(false)
    setDraft(null)
    act({ type: 'nav', url: r.url })
    ;(document.activeElement as HTMLElement | null)?.blur()
  }
  return (
    <header data-testid="browser-bar" className="flex shrink-0 flex-col border-b border-line bg-surface">
      <div className="flex items-center gap-2 px-3 py-1.5">
        <div className="min-w-0 flex-1">
          {!embedded && <h1 className="truncate text-md font-semibold text-text">{BROWSER_WORDS.title}</h1>}
          <p data-testid="browser-status" className="truncate text-xs text-text-2">
            {status || title}
          </p>
        </div>
        {onPoint && (
          <Button
            variant={pointing ? 'primary' : 'outline'}
            className="shrink-0 px-2"
            aria-pressed={pointing}
            onClick={onPoint}
          >
            {pointing ? BROWSER_WORDS.cancelPoint : BROWSER_WORDS.point}
          </Button>
        )}
        {!embedded && (
          <Button variant="outline" data-testid="browser-close" onClick={onClose}>
            {BROWSER_WORDS.close}
          </Button>
        )}
      </div>
      <div className="flex items-center gap-1 px-2 pb-1.5">
        <Button
          variant="ghost"
          className={ICON}
          aria-label={BROWSER_WORDS.back}
          data-testid="browser-back"
          onClick={() => act({ type: 'back' })}
        >
          <IconBack />
        </Button>
        <Button
          variant="ghost"
          className={ICON}
          aria-label={BROWSER_WORDS.forward}
          data-testid="browser-forward"
          onClick={() => act({ type: 'forward' })}
        >
          <IconChevron />
        </Button>
        <Button
          variant="ghost"
          className={ICON}
          aria-label={BROWSER_WORDS.reload}
          data-testid="browser-reload"
          onClick={() => act({ type: 'reload' })}
        >
          <IconReload />
        </Button>
        <input
          type="text"
          inputMode="url"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          aria-label={BROWSER_WORDS.address}
          aria-invalid={bad}
          placeholder={BROWSER_WORDS.addressHint}
          data-testid="browser-address"
          value={draft ?? url}
          onFocus={(e) => {
            setDraft(url)
            e.currentTarget.select()
          }}
          onBlur={() => {
            setDraft(null)
            setBad(false)
          }}
          onChange={(e) => {
            setDraft(e.target.value)
            setBad(false)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              submit()
            } else if (e.key === 'Escape') (e.currentTarget as HTMLInputElement).blur()
          }}
          className="h-11 min-w-0 flex-1 rounded-button border border-line bg-bg px-3 text-[16px] text-text placeholder:text-text-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
        />
      </div>
      {bad && (
        <p role="alert" className="px-3 pb-1.5 text-xs text-danger">
          {BROWSER_WORDS.refusedUrl}
        </p>
      )}
      <div className="relative">
        {pointing && (
          <p
            role="status"
            className="absolute inset-0 z-10 m-0 flex items-center bg-surface px-3 pb-1.5 text-sm text-text"
          >
            {hint}
          </p>
        )}
        <nav
          inert={pointing}
          aria-label={BROWSER_WORDS.tabs}
          data-testid="browser-tabs"
          className="flex items-center gap-1 overflow-x-auto px-2 pb-1.5"
        >
          {tabs.map((t) => {
            const name = t.title || BROWSER_WORDS.untitled
            return (
              <div
                key={t.tab_id}
                className={cn(
                  'flex min-h-11 shrink-0 items-center rounded-button border',
                  t.active ? 'border-accent bg-surface-2' : 'border-line',
                )}
              >
                <button
                  type="button"
                  data-testid="browser-tab"
                  aria-current={t.active ? 'true' : undefined}
                  onClick={() => act({ type: 'tab', op: 'select', tab_id: t.tab_id })}
                  className="max-w-36 min-h-11 truncate rounded-button px-3 text-sm text-text focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
                >
                  {name}
                </button>
                <button
                  type="button"
                  data-testid="browser-tab-close"
                  aria-label={BROWSER_WORDS.closeTab(name)}
                  onClick={() => act({ type: 'tab', op: 'close', tab_id: t.tab_id })}
                  className="grid min-h-11 min-w-11 place-items-center rounded-button text-text-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
                >
                  <IconClose width={16} height={16} />
                </button>
              </div>
            )
          })}
          <Button
            variant="ghost"
            className={ICON}
            aria-label={BROWSER_WORDS.newTab}
            data-testid="browser-tab-new"
            onClick={() => act({ type: 'tab', op: 'new' })}
          >
            <IconPlus />
          </Button>
        </nav>
      </div>
    </header>
  )
}
