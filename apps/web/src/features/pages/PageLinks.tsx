import { makePagePassword, type PageLinkT } from '@talos-app/protocol'
import { useId, useState } from 'react'
import { HttpError } from '../../lib/http.ts'
import { getPlatform } from '../../lib/platform.ts'
import { Button, Sheet, SheetClose, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from '../../ui/index.ts'
import { Switch } from '../../ui/switch.tsx'
import { type LinkTarget, usePageLinks } from './pageLinks.ts'

function dates(link: PageLinkT) {
  const date = (s: string) => new Date(s).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
  return `Shared ${date(link.shared_at)} · ${link.expires_at ? `Ends ${date(link.expires_at)}` : 'Never ends'}`
}

function Actions({
  link,
  settings = false,
  turnOff,
}: {
  link: PageLinkT
  settings?: boolean
  turnOff: (id: string) => Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const [manual, setManual] = useState(false)
  const { url } = link
  async function run(action: 'share' | 'copy' | 'off') {
    setBusy(true)
    setNote('')
    try {
      if (action === 'off') await turnOff(link.page_id)
      else if (action === 'share') await navigator.share({ url })
      else {
        const copied = await getPlatform().clipboard.write(url)
        setManual(!copied)
        setNote(copied ? 'Link copied.' : 'Select the link and copy it.')
      }
    } catch (e) {
      if (action === 'copy') setManual(true)
      if (!(e instanceof Error && e.name === 'AbortError'))
        setNote(action === 'copy' ? 'Select the link and copy it.' : 'That didn’t work. Try again.')
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <p className="m-0 text-xs text-text-2">
        {dates(link)}
        {link.protected && ' · Password required'}
      </p>
      {(!settings || manual) && (
        <input
          aria-label="Page link"
          readOnly
          value={url}
          onFocus={(e) => e.target.select()}
          className="w-full rounded-button border border-line bg-surface-2 p-3 text-sm"
        />
      )}
      <div className="flex flex-wrap items-center gap-1">
        <Button disabled={busy} variant={settings ? 'outline' : 'primary'} onClick={() => void run('copy')}>
          {settings ? 'Copy link' : 'Copy'}
        </Button>
        {!settings && typeof navigator.share === 'function' && (
          <Button disabled={busy} variant="outline" onClick={() => void run('share')}>
            Share…
          </Button>
        )}
        <Button disabled={busy} variant="danger" onClick={() => void run('off')}>
          Turn off
        </Button>
      </div>
      {note && (
        <span role="status" className="text-sm">
          {note}
        </span>
      )}
    </>
  )
}

function MakeLink({
  target,
  make,
  passwords,
  link,
  onSaved,
}: {
  target: LinkTarget
  make: ReturnType<typeof usePageLinks>['make']
  passwords: boolean
  link?: PageLinkT
  /** The password just set, shown once: the server keeps only its hash. */
  onSaved: (password: string) => void
}) {
  const switchId = useId()
  const [editing, setEditing] = useState(false)
  const [ask, setAsk] = useState(!!link?.protected)
  const [password, setPassword] = useState('')
  const [generated, setGenerated] = useState(false)
  const locked = passwords && ask
  const [days, setDays] = useState(30)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function submit() {
    setError('')
    setBusy(true)
    try {
      await make(target, days, locked ? password : undefined, link)
      onSaved(locked ? password : '')
      setEditing(false)
      setPassword('')
      setGenerated(false)
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 0
      setError(
        status === 409
          ? 'This changed. Reopen it to share the latest version.'
          : status === 507
            ? 'There’s no room for another one.'
            : status === 413
              ? 'This is too large to share.'
              : link
                ? 'Couldn’t save the change. Try again.'
                : 'Couldn’t make a link. Try again.',
      )
    } finally {
      setBusy(false)
    }
  }
  if (link && !editing)
    return passwords ? (
      <Button
        variant="outline"
        onClick={() => {
          setEditing(true)
          setAsk(true)
        }}
      >
        {link.protected ? 'Change or remove password' : 'Add password'}
      </Button>
    ) : null
  return (
    <>
      {!link && (
        <label className="flex items-center justify-between gap-3 text-sm">
          Ends
          <select
            value={days}
            disabled={busy}
            onChange={(e) => setDays(Number(e.target.value))}
            className="min-h-11 rounded-button border border-line bg-surface-2 px-3"
          >
            <option value={1}>1 day</option>
            <option value={7}>7 days</option>
            <option value={30}>30 days</option>
            <option value={0}>Never</option>
          </select>
        </label>
      )}
      {passwords && (
        <label htmlFor={switchId} className="flex min-h-11 items-center justify-between gap-3 text-sm">
          Ask for a password
          <Switch
            id={switchId}
            checked={ask}
            disabled={busy}
            onCheckedChange={(checked) => {
              setAsk(checked)
              setGenerated(false)
              setPassword('')
            }}
          />
        </label>
      )}
      {locked && (
        <div data-no-capture="" className="flex items-center gap-2">
          <input
            data-talos-protected=""
            type={generated ? 'text' : 'password'}
            value={password}
            autoComplete="new-password"
            autoCapitalize="none"
            spellCheck={false}
            disabled={busy}
            onFocus={(e) => {
              if (generated) e.target.select()
            }}
            aria-label="Password"
            placeholder="Password"
            maxLength={256}
            onChange={(e) => {
              setGenerated(false)
              setPassword(e.target.value)
            }}
            className="min-w-0 flex-1 rounded-button border border-line bg-surface-2 p-3"
          />
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => {
              setGenerated(true)
              setPassword(makePagePassword())
            }}
          >
            Make one
          </Button>
        </div>
      )}
      {!link && (!target.attachment || target.attachment.kind === 'html') && (
        <p className="m-0 text-sm text-text-2">
          Only this version is shared. To show later changes, turn off the link and make a new one.
        </p>
      )}
      <Button
        data-talos-protected=""
        onClick={() => void submit()}
        disabled={busy || (ask && !passwords) || (locked && !password.trim()) || (!!link && !locked && !link.protected)}
      >
        {link ? (locked ? 'Save password' : 'Remove password') : busy ? 'Making link…' : 'Make link'}
      </Button>
      {error && (
        <p role="alert" className="m-0 text-sm text-danger">
          {error}
        </p>
      )}
    </>
  )
}

function GivePassword({ password }: { password: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div data-no-capture="" className="flex flex-col gap-1 rounded-button bg-surface-2 p-3 text-sm">
      <div className="flex items-center justify-between gap-2">
        <span className="break-words">
          Password: <strong>{password}</strong>
        </span>
        <Button
          variant="outline"
          onClick={() => void getPlatform().clipboard.write(password).then(setCopied)}
          aria-label="Copy the password"
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <span className="text-text-2">Write it down now. Talos can’t show it again, only change it.</span>
    </div>
  )
}

export function PageLinkButton({ target }: { target: LinkTarget }) {
  const { enabled, passwords, find, links, failed, make, turnOff, refresh } = usePageLinks()
  const [password, setPassword] = useState('')
  if (!enabled) return null
  const link = find(target.id)
  const file = !!target.attachment && target.attachment.kind !== 'html'
  return (
    <Sheet
      onOpenChange={(open) => {
        setPassword('')
        if (open) void refresh()
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-1 text-xs text-text-2">
        {link && <span>Shared by link</span>}
        <SheetTrigger asChild>
          <Button variant="outline">Share link</Button>
        </SheetTrigger>
      </div>
      <SheetContent className="flex flex-col gap-3 pb-[max(1rem,env(safe-area-inset-bottom))]">
        <div className="flex items-center justify-between gap-2">
          <SheetTitle className="m-0 text-lg font-semibold">Share link</SheetTitle>
          <SheetClose asChild>
            <Button variant="ghost">Done</Button>
          </SheetClose>
        </div>
        <strong className="break-words">{target.title}</strong>
        <SheetDescription className="m-0 text-sm">
          Anyone with this link can open this {file ? 'file' : 'page'}, unless you ask for a password. They see nothing
          else in Talos.
        </SheetDescription>
        {link ? (
          <>
            <Actions key={link.url} link={link} turnOff={turnOff} />
            {link.protected && password && <GivePassword password={password} />}
            <MakeLink
              key={`edit-${link.url}`}
              target={target}
              make={make}
              passwords={passwords}
              link={link}
              onSaved={setPassword}
            />
            {!file && (
              <p className="m-0 text-sm text-text-2">
                {link.version === target.version
                  ? 'Later changes stay private.'
                  : 'This link shows an earlier version.'}{' '}
                Turn off this link and make a new one to share changes.
              </p>
            )}
          </>
        ) : failed ? (
          <Button variant="outline" onClick={() => void refresh()}>
            Couldn’t check sharing. Try again
          </Button>
        ) : links ? (
          <MakeLink target={target} make={make} passwords={passwords} onSaved={setPassword} />
        ) : (
          <span role="status">Checking…</span>
        )}
      </SheetContent>
    </Sheet>
  )
}

export function SharedPages() {
  const { enabled, links, failed, refresh, turnOff } = usePageLinks()
  if (!enabled) return null
  return (
    <section id="shared-pages" className="flex flex-col gap-3 py-4">
      <h3 className="m-0 text-base font-medium">Shared by link</h3>
      {failed ? (
        <Button variant="outline" onClick={() => void refresh()}>
          Couldn’t load your links. Try again
        </Button>
      ) : !links ? (
        <span role="status">Loading…</span>
      ) : !links.length ? (
        <p className="m-0 text-sm text-text-2">Nothing is shared by link.</p>
      ) : null}
      {links?.map((link) => (
        <div key={link.url} className="flex flex-col gap-2 border-t border-line pt-3">
          <strong className="break-words text-sm">{link.title}</strong>
          <Actions settings link={link} turnOff={turnOff} />
        </div>
      ))}
    </section>
  )
}
