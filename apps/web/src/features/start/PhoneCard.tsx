// The question about the phone, once, in the Mac app's window: setup without an invite leaves it out, so the chat comes first. It waits for
// the agent's first answer to something the person wrote, and for the end of a setup interview that has begun. The Mac app remembers that it
// still has to be asked (PhoneQuestion.swift).
import { isKnownSummary, isStartPress, KNOWN_CHOICES, type MessageT, ownValue, STOP_HERE } from '@talos-app/protocol'
import { useTalos } from '../../lib/client.ts'
import { getShell } from '../../lib/native/shell.ts'
import { Button } from '../../ui/index.ts'
import { useAsksAboutPhone } from '../settings/thismac/agentNow.ts'

const said = (m: MessageT) => m.author === 'agent' && m.kind === 'text'

function answered(all: readonly MessageT[]): boolean {
  const asked = all.findIndex((m) => m.author === 'owner' && !isStartPress(m.text))
  return asked >= 0 && all.slice(asked).some(said)
}

/** Between the interview's questions come others without "Stop here" (a card to confirm, whether the Mac stays awake): only the person's
 *  "Stop here" or "Looks right", and what the agent says to it, ends it. */
function interviewing(all: readonly MessageT[]): boolean {
  const asked = all.findLastIndex((m) => said(m) && (m.choices?.includes(STOP_HERE) || isKnownSummary(m)))
  if (asked < 0) return false
  const since = all.slice(asked + 1)
  const ended = since.findIndex((m) => m.author === 'owner' && (m.text === STOP_HERE || m.text === KNOWN_CHOICES[0]))
  return ended < 0 || !since.slice(ended).some(said)
}

export function PhoneCard({ threadId }: { threadId: string }) {
  const asks = useAsksAboutPhone()
  const due = useTalos((s) => {
    if (!asks) return false
    if (interviewing(ownValue(s.messages, threadId) ?? [])) return false
    return Object.values(s.messages).some((all) => all && answered(all))
  })
  if (!due) return null
  const answer = (connect: boolean) => getShell()?.bridge.send({ type: 'phone_question', connect })
  return (
    <section
      aria-label="Your phone"
      data-testid="phone-card"
      className="incised flex flex-col gap-2 rounded-card bg-surface p-4"
    >
      <p className="m-0 font-medium text-text">Use Talos on your phone?</p>
      <p className="m-0 text-sm text-text-2">
        Talk to your agent from anywhere. Setting it up takes about 10 minutes. You can also do it later, from the Talos
        menu or in Settings.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => answer(true)}>Connect my phone</Button>
        <Button variant="ghost" onClick={() => answer(false)}>
          Not now
        </Button>
      </div>
    </section>
  )
}
