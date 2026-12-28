import Foundation

/// Every word of the Join a server screen, in one place. The owner's words: "server", never the engineer words of the setup copy guard.
public enum JoinCopy {
  public static let choiceTitle = "Join a server"
  public static let choiceBody = "Paste the invite link someone sent you."
  public static let title = "Add your invite link"
  public static let firstRunTitle = "Got an invite? Paste it. No? Continue."
  public static let refusedTitle = "This invite didn't work"
  public static let firstRunBody = "Talos works on this Mac without one, and you can add it later."
  /// The small link under the field, and what it opens.
  public static let whatInvite = "What is an invite?"
  public static let whatInviteAnswer =
    "A link someone sent you, so that you can use Talos on your phone too. It connects your phone and this Mac through a Talos server, a computer that passes messages between them."
  public static let body = "Paste the link from your email or message. No link? Ask the person who helps you with Talos."
  /// On the invite screen while its field is empty, and with something in it: a pasted link is never passed over by accident.
  public static let goOn = "Continue"
  public static let withoutInvite = "Continue without an invite"
  /// On the invite screen, only when going on without an invite would set an earlier server setup aside (`OldRelayLeftovers`). `folder` is the
  /// real place as the owner sees it (the hidden Talos folder, `~/.config/talos/app/app-old-<date>`).
  public static func oldServerWarning(folder: String) -> String {
    "Talos found an earlier server connection on this Mac. If you go on without an invite, it is set aside in the hidden folder \(folder) and nothing is deleted. Phones paired with this Mac will stop connecting until they are paired again."
  }
  /// On the next setup screen after that move.
  public static func oldServerMoved(folder: String) -> String {
    "Talos moved the old server setup to the hidden folder \(folder); nothing was deleted. Phones paired with this Mac will stop connecting until they are paired again."
  }
  public static let oldServerNotMoved = "Talos could not set the old server setup aside, so it was left where it was. This Mac is set up without a server."
  public static let oldServerLeftInPlace = "Talos left an old server setup in place because it may still be in use. This Mac is set up without a server."
  public static func oldServerStuck(folder: String) -> String {
    "Talos could not put some old server files back. They are in the hidden folder \(folder). This Mac is set up without a server."
  }
  public static let fieldLabel = "Invite link"
  public static let fieldHint = "Paste the invite link"
  /// Under the empty field.
  public static let lost = "Lost it? Open the invite again and copy the link."
  /// The question about a pasted invite. Its server's address stands small under it (`JoinScreen.fieldHost`): it says little to most
  /// people, but it is what they agree to, so it is always there.
  public static let confirm = "Join this Talos?"
  public static let joinButton = "Join"
  public static let back = "Back"
  public static let joining = "Joining\u{2026}"
  public static let joined = "You joined this Talos"
  public static let startButton = "Start Talos"
  public static let closeButton = "Close"
  public static let tryAgain = "Try again"
  public static let switchButton = "Switch servers"
  public static let keepButton = "Keep my current server"
  /// The button that goes back to the earlier server: it names the host, because it changes which server this Mac is on.
  public static func goBack(host: String) -> String { "Go back to \(named(host))" }
  /// The server inside this app has no name a person knows, only an address of this Mac.
  static func named(_ host: String) -> String { host.hasPrefix("127.0.0.1:") ? "this Mac only" : host }
  public static func askUndo(to: String, from: String?) -> String {
    let left = from.map { "This Mac would leave \(named($0))." } ?? "This Mac would leave the server it is on now."
    return "Go back to \(named(to))? \(left) The invite you used is spent, so you would need a new invite to join it again, and you would have to connect your phone again."
  }
  public static func stay(host: String?) -> String { host.map { "Stay on \(named($0))" } ?? "Stay where I am" }
  public static let undoing = "Going back to the earlier server\u{2026}"
  public static func undone(host: String) -> String { "Went back to \(named(host))" }
  /// The command's sentence, then what clearing does (the owner's yes is asked for before it runs).
  public static func askDiscard(why: String) -> String {
    why + " Clear it and go on? Talos first checks that this Mac still works with its current server, then sets the unfinished change aside (it is kept, not deleted) and tries again."
  }
  public static let discardButton = "Clear it and go on"
  public static let notNow = "Not now"
  public static let discarding = "Clearing the unfinished change\u{2026}"
  public static let undoNeededButton = "Undo the last server change"
  public static let rejoinButton = "Paste a new invite"
  public static let copyDetails = "Copy details"
  public static let copied = "Copied"
  public static let copyForIT = "Copy for your IT team"
  /// The request a sentence holds for the company's IT team (the words in quotes after "ask your IT team:"), with the server's address
  /// when the sentence doesn't name it; nil when it holds none.
  public static func forIT(_ line: String, host: String? = nil) -> String? {
    // nothing answered: the sentence only offers the request (join-text.ts noAnswer), as a typing mistake looks the same
    if line.hasSuffix("Copy a request for your IT team.") {
      return host.map { "Please let this Mac reach \($0) on port 443, WebSocket included." }
    }
    guard let ask = line.range(of: "sk your IT team: \""), let end = line[ask.upperBound...].firstIndex(of: "\"") else { return nil }
    let please = String(line[ask.upperBound..<end])
    guard let host, !please.contains(host) else { return please }
    return please + " (" + host + ")"
  }
  public static let startedNote = "Your agent is stopped. Start it to connect to this server."
  public static let restartNote = "Restart your agent so it connects to this server."
  public static let restartButton = "Restart your agent"
  public static let settingsButton = "Join a server\u{2026}"

  public static let notALink = "That doesn't look like an invite link. Paste the whole link you were sent."
  public static let noCode = "That is a server address, but it has no invite code. Paste the whole link you were sent."
  public static let timedOut = "Joining took too long. Check your internet connection, wait a few minutes, then try again with the same link."
  public static let unreadable = "Talos couldn't read the answer from joining. Try again with the same link."
  /// Why a question to the server did not end with a yes, in one sentence. Empty for a yes.
  public static func why(_ outcome: JoinOutcome) -> String {
    switch outcome {
    case .joined: return ""
    case .refused(let why), .needsReplace(_, let why), .needsDiscard(let why), .needsUndo(let why), .needsRejoin(let why), .unknownNeed(let why): return why
    case .unfinished: return repairStuck
    case .timedOut: return timedOut
    case .unreadable: return unreadable
    case .cannotRun: return cannotRun
    }
  }
  public static let cannotRun = "Talos couldn't find its own tools to join with. Quit and open Talos, then try again."
  /// The repair of an earlier switch could not be done: not "quit and open Talos", which is what the command says and what she just did.
  public static let repairStuck =
    "Talos couldn't finish an earlier change to this Mac's server. Wait a minute and try again. If it keeps happening, ask the person who sent the invite for help."

  public static let nothingToUndoWhy = "There is nothing to undo."
  public static let undoFailedWhy = "Talos couldn't put the earlier server back. Quit and open Talos, then try again."

  /// The sentence the command answers when an earlier switch did not finish: the app runs the undo itself.
  public static let unfinishedWhy = "A change to this Mac's server didn't finish. Open Talos to finish it."

  public static func trouble(_ t: JoinScreen.Trouble) -> String {
    switch t {
    case .timedOut: return timedOut
    case .unreadable: return unreadable
    case .cannotRun: return cannotRun
    }
  }

  /// What a screen can show on its own (the command's own sentences come from it and are shown as they are).
  public static var all: [String] {
    [
      choiceTitle, choiceBody, title, firstRunTitle, refusedTitle, firstRunBody, whatInvite, whatInviteAnswer, body, goOn, withoutInvite, fieldLabel, fieldHint, lost, confirm, joinButton, back,
      joining, joined, startButton, closeButton, tryAgain, switchButton, keepButton,
      goBack(host: "talos.example.com"), askDiscard(why: "A sentence."), discardButton, notNow, discarding, undoNeededButton, rejoinButton, askUndo(to: "talos.example.com", from: "other.example.com"), askUndo(to: "talos.example.com", from: nil), stay(host: "other.example.com"), stay(host: nil), undoing, undone(host: "talos.example.com"), copyDetails, copied, copyForIT, oldServerWarning(folder: "~/.config/talos/app/app-old-2026-12-13"), oldServerMoved(folder: "~/.config/talos/app/app-old-2026-12-13"), oldServerNotMoved,
      oldServerLeftInPlace, oldServerStuck(folder: "~/.config/talos/app/app-old-2026-12-13"), startedNote, restartNote, restartButton, settingsButton,
      notALink, noCode, timedOut, unreadable, cannotRun, repairStuck,
    ]
  }
}
