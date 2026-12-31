import { isDevInvite, parseInvite, webRoutes as routes } from '@talos-app/protocol'
import { useState } from 'react'
import { useLocation } from 'react-router'
import { readClientPlatform } from '../../lib/clientPlatform.ts'
import { getPlatform } from '../../lib/platform.ts'
import { Button } from '../../ui/index.ts'

/** The Mac redeems the invite with its own key. Opening an email on a phone must leave it usable on the Mac. */
export function JoinInvitePage() {
  const { pathname, search, hash } = useLocation()
  const link = window.location.origin + pathname + search + hash
  return <InviteInstructions key={link} link={link} />
}

function InviteInstructions({ link }: { link: string }) {
  const invite = parseInvite(link)
  const valid = !!invite?.code && !isDevInvite(invite)
  return (
    <main className="grid min-h-dvh place-items-center bg-bg p-4">
      <div className="flex w-full max-w-[420px] flex-col items-center gap-4 incised rounded-card bg-surface p-7 text-center">
        <h1 className="m-0 font-display text-2xl font-semibold">
          {valid ? "You're invited to Talos" : 'Your Talos invite'}
        </h1>
        {!valid ? (
          <p className="m-0 text-text-2">
            This link is incomplete or invalid. Ask the person who invited you to send a new link.
          </p>
        ) : (
          <>
            <p className="m-0 text-text-2">Talos is an AI assistant that works on your Mac.</p>
            {readClientPlatform() === 'desktop' ? (
              <OnMac link={link} />
            ) : (
              <p className="m-0">This link belongs on a Mac. Open the same email or message there to get started.</p>
            )}
          </>
        )}
      </div>
    </main>
  )
}

function OnMac({ link }: { link: string }) {
  const [notice, setNotice] = useState('')
  async function copy() {
    const copied = await getPlatform().clipboard.write(link)
    setNotice(copied ? 'Invite link copied.' : 'Copy the link from the address bar instead.')
  }
  return (
    <>
      {/* A plain address without the invite: the download starts and this page, with the invite, stays open. */}
      <Button asChild className="w-full">
        <a href={routes.macDownload.path}>Download Talos for Mac</a>
      </Button>
      <p className="m-0">Already have Talos? Open it.</p>
      <p className="m-0">When Talos asks for your invite link, copy it here and paste it there.</p>
      <Button variant="outline" className="w-full" onClick={copy}>
        Copy invite link
      </Button>
      {notice && (
        <p role="status" className="m-0 text-text-2">
          {notice}
        </p>
      )}
    </>
  )
}
