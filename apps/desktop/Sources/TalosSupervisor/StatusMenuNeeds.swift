import TalosDesktopCore

extension StatusMenuModel.Facts {
  /// What the supervisor says it needs, as the menu's facts. Not every need is a question at this Mac: a server it cannot reach is
  /// said as that, and so is another copy of Talos in this one's place; a bridge that is not up is something to look at, and a sign-in screen is the sign-in.
  public mutating func add(needsYou: Supervisor.NeedsYou?) {
    switch needsYou {
    case nil, .stuck, .notReading, .stalled: break  // the agent's own state says these
    case .relayUnreachable(_, _, takenOver: true): takenOver = true
    case .relayUnreachable(_, let trouble, takenOver: false):
      serverUnreachable = true
      serverReasonKnown = trouble != nil
    case .bridgeNotLive: needsALook = true
    case .dialog(let label): if Supervisor.isSignIn(label: label) { signedOut = true } else { needsYouHere = true }
    default: needsYouHere = true
    }
  }
}
