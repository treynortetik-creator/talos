import { isDevInvite, parseInvite } from '@talos-app/protocol'
import { useState } from 'react'
import { useLocation } from 'react-router'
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
  const [notice, setNotice] = useState('')
  async function copy() {
    const copied = await getPlatform().clipboard.write(link)
    setNotice(copied ? 'Invite link copied.' : 'Copy the link from the address bar instead.')
  }
  return (
    <main className="mx-auto flex max-w-lg flex-col gap-4 p-6">
      <h1 className="font-display text-2xl font-semibold">Your Talos invite</h1>
      {invite?.code && !isDevInvite(invite) ? (
        <>
          <p>Open Talos on your Mac. During setup, paste this link and choose Join to connect to {invite.host}.</p>
          <Button onClick={copy}>Copy invite link</Button>
          <p>
            On your phone? Open the same email or Slack message on your Mac. You can connect your phone after setup.
          </p>
          {notice && <p role="status">{notice}</p>}
        </>
      ) : (
        <p>This link is incomplete or invalid. Ask the person who invited you to send a new link.</p>
      )}
    </main>
  )
}
