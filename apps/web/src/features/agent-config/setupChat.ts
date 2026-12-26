// "Set up my agent": starts or resumes the optional setup interview in the agent's own chat. The interview itself is the kit's
// talos-interview skill; this only sends the one message that asks the agent to begin.
import type { TalosClient } from '../../lib/client.ts'

// The owner reads this as their own message. "Set yourself up" is what makes the agent start (or resume) the talos-interview skill.
export const SETUP_KICKOFF = 'Get to know me and set yourself up: ask me a few questions.'

// One run in flight per client (per agent connection), never one for the whole page.
const running = new WeakMap<TalosClient, Promise<string>>()

/** Asks once, however often it is tapped: not again while the agent has not answered the last time. Gives the chat's id. */
export function startSetup(client: TalosClient): Promise<string> {
  const inFlight = running.get(client)
  if (inFlight) return inFlight
  const run = (async () => {
    const { config, messages } = client.store.getState()
    const main = config?.default_thread ?? 'general'
    const last = messages[main]?.at(-1)
    if (last?.author !== 'owner' || last.text !== SETUP_KICKOFF)
      await client.sendMessage({ threadId: main, text: SETUP_KICKOFF })
    return main
  })()
  running.set(client, run)
  const clear = () => {
    if (running.get(client) === run) running.delete(client)
  }
  run.then(clear, clear)
  return run
}
