import Foundation

/// What the Blocked screen says, once. A start can be blocked by several things held by one other session (Telegram, the
/// bridge, the channels), and the notice repeats the first of them; the screen used to print the same warning three times
/// (first real Mac run, 2026-11-01).
public enum BlockedText {
  /// The button that starts Adopt, worded exactly as the screen shows it.
  public static let adoptButton = "Take over an agent that's already running"

  /// Settings' line while nothing is set up yet; it names the button by its own constant.
  public static let notSetUpLine =
    "Not set up yet. \(MacWords.finishSetup) Nothing starts before then, and changes you make here are kept until you do."

  /// The one-shot button on the Blocked screen, and what it risks.
  public static let startAnywayButton = "Start anyway"
  /// What Start anyway does for this card: for an earlier session it takes that session over as this agent's; otherwise it runs a second agent.
  public static func startAnywayWarning(_ blockers: [TakeoverCheck.Blocker]) -> String {
    blockers.contains { $0.resource == .strangeSession }
      ? "Start anyway uses that agent as this one. Do this only if it is the one you started."
      : startAnywayWarning
  }
  public static let startAnywayWarning =
    "Starting anyway runs a second agent beside it. Both may answer the same messages, and the wrong one may end up connected."

  /// Another agent in this very folder: a plain card with two buttons. Starting beside it is never offered.
  public static let folderAgentBase = "Another Talos agent is already running in this folder."
  public static let stopItButton = "Stop it and continue"
  public static let cancelButton = "Cancel"
  static let againTail = " It was started again after Talos stopped it."
  public static func folderAgentLine(runsIn: String? = nil, startedAgain: Bool = false) -> String {
    folderAgentBase + (runsIn.map { " It runs in \($0)." } ?? "") + (startedAgain ? againTail : "")
  }
  /// An agent at Talos's own terminal socket that has no launch marker: most likely an earlier Talos one. Never offered for Stop.
  public static func strangeSessionLine(folder: String?) -> String {
    "An earlier Talos agent is still running in the background\(folder.map { " in \($0)" } ?? ""), and Talos can\u{2019}t tell whether it is this one\u{2019}s."
  }
  /// Claude is open in the agent folder with no sign that it is an old kit's agent: it is the owner's own, and the start goes on.
  public static let alsoOpenLine = "Claude is also open in this folder."
  public static let folderUnknownLine = "Talos couldn\u{2019}t check whether another agent is already running in this folder."
  /// A leftover Telegram connector: named by its own pid and what it is, in plain words.
  public static func telegramHolderLine(pid: Int32, command: String?) -> String {
    "A leftover Telegram connector (pid \(pid), \(command.map { "a \($0) program" } ?? "a program")) is still running and holds your Telegram bot."
  }

  /// Whether the Blocked screen offers "Start anyway": only when something blocks, and never when Telegram is a holder (that
  /// ban stands: two pollers on one bot is what breaks the live chat) or another agent runs in this folder or in the terminal.
  public static func offersStartAnyway(_ blockers: [TakeoverCheck.Blocker]) -> Bool {
    !blockers.isEmpty && !blockers.contains { $0.resource == .telegram || $0.resource == .folderAgent }
  }

  /// "Stop it and continue" is offered for what Talos may end: an agent in this folder or the terminal, a leftover Telegram connector.
  public static func offersStopIt(_ blockers: [TakeoverCheck.Blocker]) -> Bool { blockers.contains { $0.isStoppable } }

  /// What the menu offers for a blocked start, the one place it is decided: "Stop it and continue" wins over "Start anyway", and nil
  /// means the not-running card's own button (Try again) is the answer. Only one of the three ever shows.
  public enum MenuOffer: Equatable, Sendable { case stopIt, startAnyway }

  public static func menuOffer(_ blockers: [TakeoverCheck.Blocker]) -> MenuOffer? {
    if offersStopIt(blockers) { return .stopIt }
    if offersStartAnyway(blockers) { return .startAnyway }
    return nil
  }

  /// One line per other session, naming everything it holds. An agent in this folder or the terminal and a leftover Telegram connector
  /// (no session behind it to name) have a sentence of their own.
  public static func lines(_ blockers: [TakeoverCheck.Blocker]) -> [String] {
    let own = blockers.filter(\.hasOwnSentence)
    return own.map(\.message) + linesForOthers(blockers.filter { !$0.hasOwnSentence })
  }

  static func linesForOthers(_ blockers: [TakeoverCheck.Blocker]) -> [String] {
    var order: [Int32] = []
    var held: [Int32: [String]] = [:]
    var folder: [Int32: String] = [:]
    for b in blockers {
      if held[b.sessionPid] == nil { order.append(b.sessionPid) }
      var list = held[b.sessionPid] ?? []
      if !list.contains(b.resource.rawValue) { list.append(b.resource.rawValue) }
      held[b.sessionPid] = list
      if let f = b.folder, folder[b.sessionPid] == nil { folder[b.sessionPid] = f }
    }
    return order.map { pid in
      let f = folder[pid].map { ", folder \($0)" } ?? ""
      return "Another Claude (pid \(pid)\(f)) is already using \(join(held[pid] ?? [])). Quit it first, or press \u{201C}\(adoptButton)\u{201D} to take it over."
    }
  }

  /// The notice line under the status. While the Blocked screen itself lists the holders, the notice that repeats them is
  /// dropped; any other notice stays.
  public static func notice(_ text: String, whileBlocked blocked: Bool) -> String {
    blocked && text.hasPrefix(SupervisorNotice.blocked) ? "" : text
  }

  static func join(_ items: [String]) -> String {
    switch items.count {
    case 0: return "the channels"
    case 1: return items[0]
    case 2: return items[0] + " and " + items[1]
    default: return items.dropLast().joined(separator: ", ") + " and " + items[items.count - 1]
    }
  }
}
