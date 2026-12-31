// The plain sentences `talos-app join` answers with (the Mac app shows them as they are).
import { INVITE_NOT_AN_INVITE } from '@talos-app/protocol'

const UNREACHABLE = "Can't reach that server. Check the link and your internet connection."

export const JOIN_WHY = {
  used: 'This invite was already used. If that was this Mac and it was reset, ask the person who sent it to reset the server.',
  expired: 'This invite has expired. Ask the person who sent it for a new one.',
  revoked: 'This invite was canceled. Ask the person who sent it for a new one.',
  hasMac:
    'A Mac is already connected to this Talos server. To use this Mac, ask the person who sent the invite for one that replaces the connected Mac.',
  hasMacReplace:
    "That server already has a Mac connected and wouldn't switch it to this Mac's new key. If that Mac is lost, the person who runs the server can set up an invite that replaces it. A server on an older Talos may need updating first.",
  unreachable: UNREACHABLE,
  /** Nothing answered at all: a typing mistake at home, or a company's network that drops it. The Mac app has the request (JoinCopy.forIT). */
  noAnswer: `${UNREACHABLE} At work? Copy a request for your IT team.`,
  notInvite: INVITE_NOT_AN_INVITE,
  wrongHost:
    "This invite names a different address than the server's own. Ask the person who sent it to check the server's address setting and send a new invite.",
  notAccepted:
    "That server took the invite but didn't accept this Mac's key, so nothing was changed. Try again in a minute.",
  tooMany: 'Too many tries. Wait a minute and try again.',
  setup: "Talos couldn't get this computer ready to join. Quit and open Talos, then try again.",
  busy: 'Another join is already running. Wait a moment and try again.',
  nothingToUndo: 'There is nothing to undo.',
  unfinished: "A change to this Mac's server didn't finish. Open Talos to finish it.",
  stuck: "A change to this Mac's server didn't finish and can't be finished on its own. Open Talos to clear it.",
  discardRefused:
    "This Mac can't reach its current server with its current key, so the unfinished change was left as it is.",
  nothingToDiscard: 'There is no unfinished change to clear.',
  needUndo:
    "This Mac's key and its server don't match after an unfinished change. Undo the last server change to put the earlier one back.",
  stdinTimeout: "The invite didn't arrive in time. Try again.",
  undoFailed: "Talos couldn't put the earlier server back. Quit and open Talos, then try again.",
  askNo: 'A device said no, so nothing was changed. Your agent stays on the old Mac.',
  askExpired:
    'Nobody said yes within ten minutes, so nothing was changed. Start again when you have a connected phone or browser at hand.',
  askTooMany: 'This Mac asked too often. Wait an hour and try again.',
  askNoMac: 'No Mac is connected to that server yet. Use the invite for it instead.',
  askWrongHost: "That is not the server's own address. Use the address you open Talos with in a browser.",
  askOlder: 'That server runs an older Talos that cannot let a new Mac take over. Update the server first.',
  askFixedKey:
    'On this server the Mac is set by hand. On Railway, open your Talos service, then Variables, and take BRIDGE_PUBKEY_FORCE out. Then start again.',
  askNoDevice:
    'No phone or browser is connected to your agent anymore, so none can say yes. You can still let this Mac in at Railway: the Talos setup guide says how, under "Setting up a new Mac".',
  agent: 'Joining a server is done in the Talos app, not from an agent session.',
  usage: 'Give either the whole invite (--link) or a host and a code (--host and --code), not both.',
  usageAsk: '--ask goes with --host, and with neither a code nor a link.',
  usageUndo: '--undo stands alone: no invite and no --replace.',
  usageDiscard: '--discard-unfinished stands alone: no invite, no --replace and no --undo.',
} as const

/** The same answers to a person who set the server up themselves (`join --own`): nobody sent them an invite. */
export const OWN_SERVER_WHY = {
  silent: 'Nothing answers at that address yet. A new server needs a minute or two. Check the address, then try again.',
  other: "Something answers there, but it isn't Talos. Copy the address your host shows for the new server.",
  noAddress: "That doesn't look like a web address. Copy the address your host shows for the new server.",
  code: 'That server has another code. Press Copy code in step 1.',
  ended: 'That code no longer works. Check the address. If it’s right, press New code in step 1, then Copy code.',
  hasMac: 'Another Mac is already connected to that server. Set up a new server for this Mac.',
  wrongHost: "That isn't the address the server knows for itself. Copy the one your host shows for it.",
} as const

const OWN_WHY: Record<string, string> = {
  [JOIN_WHY.used]: OWN_SERVER_WHY.hasMac,
  [JOIN_WHY.hasMac]: OWN_SERVER_WHY.hasMac,
  [JOIN_WHY.hasMacReplace]: OWN_SERVER_WHY.hasMac,
  [JOIN_WHY.wrongHost]: OWN_SERVER_WHY.wrongHost,
  [JOIN_WHY.unreachable]: OWN_SERVER_WHY.other,
  [JOIN_WHY.noAnswer]: OWN_SERVER_WHY.silent,
}

export function ownJoinWhy(why: string, host: string): string {
  const ended = why === JOIN_WHY.expired || why === JOIN_WHY.revoked
  if (!ended && why !== JOIN_WHY.notInvite) return OWN_WHY[why] ?? why
  const where = host.endsWith('.up.railway.app')
    ? 'At Railway, open talos, then Variables, JOIN_CODE. Paste the code, then press Deploy.'
    : 'Paste the code where your host asks for JOIN_CODE.'
  return `${ended ? OWN_SERVER_WHY.ended : OWN_SERVER_WHY.code} ${where} Wait a minute, then try again.`
}

export const REASONS: Record<string, string> = {
  used: JOIN_WHY.used,
  expired: JOIN_WHY.expired,
  revoked: JOIN_WHY.revoked,
  has_mac: JOIN_WHY.hasMac,
  invalid: JOIN_WHY.notInvite,
  wrong_host: JOIN_WHY.wrongHost,
}
