// `/memory/nyx`: Nyx, the quiet row at the foot of Memory for an owner who has connected one. This screen only saves where the owner's Nyx lives (`memory.nyx_url`) and
// links out to it. "Connected" means the address is saved: Talos cannot see a Nyx sign-in, and holds no Nyx credentials.
import { nyxHost, nyxOpenUrl } from '@talos-app/protocol'
import { useCallback, useState } from 'react'
import { useTalos } from '../../lib/client.ts'
import { getPlatform } from '../../lib/platform.ts'
import { IconBack } from '../../ui/icons.tsx'
import { Button, buttonVariants } from '../../ui/index.ts'
import { Link } from '../../ui/link.tsx'
import { ScrollRegion } from '../../ui/ScrollRegion.tsx'
import { useWriteBlock } from '../settings/offline.ts'
import { MEMORY_TEXT } from './memoryText.ts'
import { NyxAgents } from './NyxAgents.tsx'
import { NyxForm } from './NyxForm.tsx'
import { NyxSearch } from './NyxSearch.tsx'
import { NYX_TEXT } from './nyxText.ts'

const link = `${buttonVariants()} no-underline`

/** An outside link: opened through the platform (so the iPhone app hands it to the system), a plain link if that is refused. */
function OutLink({ href, className, children }: { href: string; className: string; children: React.ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={className}
      onClick={(e) => {
        if (getPlatform().openExternal(href)) e.preventDefault()
      }}
    >
      {children}
    </a>
  )
}

export function NyxScreen() {
  const config = useTalos((s) => s.config)
  const block = useWriteBlock()
  const saved = config?.memory?.nyx_url
  const [changing, setChanging] = useState(false)
  const [after, setAfter] = useState<{ signIn: string } | null>(null)
  const clearAfter = useCallback(() => setAfter(null), [])

  const open = saved ? nyxOpenUrl(saved) : null
  const host = saved ? nyxHost(saved) : null
  const connected = open !== null && host !== null

  let body: React.ReactNode
  if (!config)
    body = (
      <p role="status" className="m-0 text-text-2">
        {NYX_TEXT.loading}
      </p>
    )
  else if (!connected || changing)
    body = (
      <NyxForm
        key={changing ? 'change' : 'connect'}
        initial={changing && saved ? saved : ''}
        block={block}
        {...(changing ? { onCancel: () => setChanging(false) } : {})}
        onSaved={(r) => {
          setAfter(r)
          setChanging(false)
        }}
      />
    )
  else
    body = (
      <>
        <p className="m-0 font-medium" data-testid="nyx-connected">
          {NYX_TEXT.connectedTo(host)}
        </p>
        {after && (
          <p role="status" className="m-0 text-sm text-text-2" data-testid="nyx-after">
            {NYX_TEXT.saved}{' '}
            <OutLink href={after.signIn} className="text-accent-text underline">
              {NYX_TEXT.signIn}
            </OutLink>
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <OutLink href={open} className={link}>
            {NYX_TEXT.open}
          </OutLink>
          <Button
            variant="outline"
            onClick={() => {
              setAfter(null)
              setChanging(true)
            }}
          >
            {NYX_TEXT.change}
          </Button>
        </div>
        <NyxSearch saved={saved as string} onSignIn={clearAfter} />
        <NyxAgents saved={saved as string} />
      </>
    )

  return (
    <section className="flex h-full min-h-0 flex-col" data-testid="memory-screen">
      <header className="flex flex-col gap-1 border-b border-line/60 p-4">
        <Link to="/memory" className="inline-flex min-h-11 items-center gap-1 self-start text-sm text-accent-text">
          <IconBack width={18} height={18} aria-hidden="true" />
          {MEMORY_TEXT.title}
        </Link>
        <h1 className="m-0 font-display text-2xl font-semibold">{NYX_TEXT.title}</h1>
        {!connected && <p className="m-0 text-sm text-text-2">{NYX_TEXT.intro}</p>}
      </header>
      <ScrollRegion label={NYX_TEXT.title} className="min-h-0 flex-1 overflow-y-auto">
        <div className="flex flex-col gap-4 p-4" data-testid="nyx-body">
          {body}
        </div>
      </ScrollRegion>
    </section>
  )
}
