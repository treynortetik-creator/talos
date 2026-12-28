// The one question about staying awake: the agent asks it when there is a first reminder to stay awake for, not setup. Someone new hears
// it by the note of their first hello (onboarding-hello.ts). An agent that was there before gets no such note, so the bridge puts the
// question into the word that a job is saved: once per install, only on a Mac that Talos may let sleep, and never after that hello.
import { desktopJsonPath, readDesktopSettings } from './app-managed.ts'
import type { BridgeContext } from './context.ts'
import { ownerHost } from './platform.ts'

export const HELLO_KV = 'onboarding_hello'
const ASKED_KV = 'awake_question'
const QUESTION = 'Shall this Mac stay awake so that I can remind you?'

/** What the agent is told to do; the note says when. */
export const ASK_AWAKE = `ask once: "${QUESTION}" with the choices "Yes, keep it awake" and "No, let it sleep". On yes, set \`keep_awake_on_ac\` to true with \`config_propose\`, and when it says it is saved: "Done. While it's plugged in, this Mac stays awake. Closing the lid can still put it to sleep." If that doesn't work, tell them where it is: Settings, This Mac, General.`

/** The hello went out, so its note has the question. */
function toldByHello(kv: string | undefined): boolean {
  try {
    return kv !== undefined && JSON.parse(kv).state === 'sent'
  } catch {
    return false
  }
}

/** Whether to ask with the job that was just saved. A yes here uses up the once, before anything is sent. */
export function claimAwakeQuestion(ctx: BridgeContext): boolean {
  if (ownerHost() !== 'mac' || ctx.store.kvGet(ASKED_KV) !== undefined) return false
  if (toldByHello(ctx.store.kvGet(HELLO_KV))) return false
  // the switch is the Mac app's: without its settings nobody could turn it on
  const mac = readDesktopSettings(desktopJsonPath(ctx.env.userHome))
  if (!mac || mac.keepAwake === true) return false
  ctx.store.kvSet(ASKED_KV, new Date(ctx.clock.now()).toISOString())
  return true
}
