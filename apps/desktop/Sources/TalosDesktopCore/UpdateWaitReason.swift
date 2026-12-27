import Foundation

/// Every reason the app's updater waits, skips or puts an update off. `logToken` is the reason's text in the audit log (`why=...`);
/// people and tests search for it, so it does not change. The updater's quiet look (`AutoUpdater.Hooks.look`) and `UpdateStatus`
/// carry these tokens, and `init(logToken:)` reads one back. Nothing else writes or matches a reason's text.
public enum UpdateWaitReason: Equatable, Sendable {
  // Main (`Supervisor.autoUpdateLook`)
  /// Main is between starts or stops.
  case mainPhase(MainPhase)
  case mainNeedsOwner
  case mainUnreadable
  /// No answer from the agent list, and the pane printed lately.
  case mainBusy
  /// What the agent list says Main is doing, when it is not idle.
  case mainActivity(String)
  /// Unsent text in Main's box. An automatic update waits on it; an Update now does not.
  case mainDraft
  case mainKeys

  // thread sessions (`WorkerManager.autoUpdateLook`)
  case thread(id: String, ThreadHold)
  case threadRestartUnderWay

  // live work under a session's pane (`ProcTable.waitReason`); `String` names the processes
  case backgroundWork(String)
  case threadBackgroundWork(String)
  /// The process list could not be read: unknown is not quiet.
  case processListUnreadable
  case threadProcessListUnreadable

  // the updater's own (`AutoUpdater`)
  case ownerWrote
  /// The setup window is open, unfinished, and in use (`SetupInUse`). An automatic update waits on it; the owner's Update now does not.
  case setupInUse
  case appNotHealthy
  case mainWouldNotRestart
  case interruptedListNotSaved
  case draftCopyNotKept
  case switchedOff
  /// A wait gave up while the last look itself named nothing.
  case notQuiet
  /// An Update now whose looks are quiet, but not yet enough of them in a row.
  case quietLooks
  case draftPartialOrUnreadable
  case draftPartial
  case draftCannotKeep
  case draftUnchanged
  /// #2115: too little free memory to install (AutoUpdaterMemory.swift).
  case memoryLow

  /// A token no case above writes; kept as it came.
  case unrecognized(String)

  public enum MainPhase: String, Equatable, Sendable, CaseIterable {
    case starting, cleaningUp = "cleaning up", waitingToRestart = "waiting to restart", stopping
  }

  public enum ThreadHold: String, Equatable, Sendable, CaseIterable {
    case beingAdopted = "being adopted", busy, starting, stopping
  }

  /// How both forms of "something runs in the background under a thread" begin.
  public static let threadBackgroundPrefix = "thread background work"
  private static let backgroundHead = "background work: "
  private static let threadHead = "thread "
  private static let mainHead = "main "

  public var logToken: String {
    switch self {
    case .mainPhase(let p): return Self.mainHead + p.rawValue
    case .mainNeedsOwner: return "main needs the owner"
    case .mainUnreadable: return "main unreadable"
    case .mainBusy: return "main busy"
    case .mainActivity(let a): return Self.mainHead + a
    case .mainDraft: return "main has a draft"
    case .mainKeys: return "main keys"
    case .thread(let id, let hold): return "\(Self.threadHead)\(id) \(hold.rawValue)"
    case .threadRestartUnderWay: return "a thread restart is under way"
    case .backgroundWork(let found): return Self.backgroundHead + found
    case .threadBackgroundWork(let found): return Self.threadHead + Self.backgroundHead + found
    case .processListUnreadable: return "the process list could not be read"
    // begins with `threadBackgroundPrefix`: it holds an update as background work under a thread does
    case .threadProcessListUnreadable: return "thread background work: the process list could not be read"
    case .ownerWrote: return "the owner wrote"
    case .setupInUse: return "setup is in use"
    case .appNotHealthy: return "this app is not healthy itself"
    case .mainWouldNotRestart: return "Main would not come back from a restart"
    case .interruptedListNotSaved: return "the list of interrupted threads could not be saved"
    case .draftCopyNotKept: return "a copy of the unsent text could not be kept whole"
    case .switchedOff: return "switched off"
    case .notQuiet: return "not quiet"
    case .quietLooks: return "quiet looks"
    case .draftPartialOrUnreadable: return "partial_or_unreadable"
    case .draftPartial: return "partial"
    case .draftCannotKeep: return "cannot_keep"
    case .draftUnchanged: return "draft unchanged for 2 hours; keeping a copy"
    case .memoryLow: return "memory is low"
    case .unrecognized(let text): return text
    }
  }

  /// The reasons whose token is always the same text.
  static let fixed: [UpdateWaitReason] =
    MainPhase.allCases.map(UpdateWaitReason.mainPhase) + [
      .mainNeedsOwner, .mainUnreadable, .mainBusy, .mainDraft, .mainKeys, .threadRestartUnderWay, .processListUnreadable,
      .threadProcessListUnreadable, .ownerWrote, .setupInUse, .appNotHealthy, .mainWouldNotRestart, .interruptedListNotSaved, .draftCopyNotKept,
      .switchedOff, .notQuiet, .quietLooks, .draftPartialOrUnreadable, .draftPartial, .draftCannotKeep, .draftUnchanged,
      .memoryLow,
    ]

  public init(logToken text: String) {
    if let known = Self.fixed.first(where: { $0.logToken == text }) {
      self = known
    } else if text.hasPrefix(Self.backgroundHead) {
      self = .backgroundWork(String(text.dropFirst(Self.backgroundHead.count)))
    } else if text.hasPrefix(Self.threadHead + Self.backgroundHead) {
      self = .threadBackgroundWork(String(text.dropFirst(Self.threadHead.count + Self.backgroundHead.count)))
    } else if text.hasPrefix(Self.mainHead) {
      self = .mainActivity(String(text.dropFirst(Self.mainHead.count)))
    } else {
      self = Self.threadSession(text) ?? .unrecognized(text)
    }
  }

  /// `thread <id> <hold>`, exactly.
  private static func threadSession(_ text: String) -> UpdateWaitReason? {
    guard text.hasPrefix(threadHead), !text.hasPrefix(threadBackgroundPrefix) else { return nil }
    let rest = text.dropFirst(threadHead.count)
    guard let space = rest.firstIndex(of: " "), space > rest.startIndex,
      let hold = ThreadHold(rawValue: String(rest[rest.index(after: space)...]))
    else { return nil }
    return .thread(id: String(rest[..<space]), hold)
  }

  /// A reason as it reads for the thread panes: the background-work look is the same one, and only the pane it ran under differs.
  public var underThreads: UpdateWaitReason {
    switch self {
    case .backgroundWork(let found): return .threadBackgroundWork(found)
    case .processListUnreadable: return .threadProcessListUnreadable
    default: return self
    }
  }

  /// It belongs to the thread agents (never to Main): an Update now waits for these like for Main (the same 2 hours, then it says
  /// so), and only the owner's "Update now anyway" goes past them sooner.
  public var isThread: Bool {
    switch self {
    case .thread, .threadRestartUnderWay, .threadBackgroundWork, .threadProcessListUnreadable: return true
    case .unrecognized(let text): return text.hasPrefix(Self.threadHead)
    default: return false
    }
  }

  /// #1827: what still holds an update after the grace window or an Update now: only the owner's own hands (keys in an attached client, a message
  /// just sent). Agents at work, and unsent text (a copy is kept), do not.
  public var holdsPastGrace: Bool { self == .mainKeys || self == .ownerWrote || self == .setupInUse }

  /// Something runs in the background under a thread, with no thread named.
  public var isThreadBackground: Bool { logToken.hasPrefix(Self.threadBackgroundPrefix) }

  /// The thread this names; nil for the ones that name none.
  public var threadId: String? {
    switch self {
    case .thread(let id, _): return id
    case .unrecognized(let text):
      guard text.hasPrefix(Self.threadHead), !text.hasPrefix(Self.threadBackgroundPrefix) else { return nil }
      let id = text.dropFirst(Self.threadHead.count).prefix { $0 != " " }
      return id.isEmpty ? nil : String(id)
    default: return nil
    }
  }

  /// A list of reasons as one `why=` value.
  public static func logText(_ reasons: [UpdateWaitReason]) -> String { reasons.map(\.logToken).joined(separator: "; ") }

  // MARK: the owner's words

  public struct Words: Equatable, Sendable {
    /// Finishes "Talos <version> is ready, but ...".
    public var clause: String
    /// The headline while an Update now waits.
    public var headline: String
  }

  private static let busy = Words(clause: "your agent is busy", headline: "Waiting for your agent to finish its turn")
  private static let background = Words(clause: "an agent is running something in the background", headline: "Waiting for background work")
  private static let draftInMain = Words(clause: "a message is waiting to be sent", headline: "Waiting: you have unsent text in your main chat")
  private static let draftElsewhere = Words(
    clause: "a message is waiting to be sent", headline: "Waiting: you have unsent text in one of your chats")
  private static let typing = Words(clause: "you are typing", headline: "Waiting: you are typing")
  private static let needsOwner = Words(clause: "your agent is waiting for you", headline: "Waiting: your agent is waiting for you")
  private static let restarting = Words(clause: "your agent is restarting", headline: "Waiting: your agent is restarting")

  /// What the owner is told while this holds an update: the one place the words are chosen.
  public var words: Words {
    switch self {
    case .mainPhase(let phase):
      switch phase {
      case .cleaningUp, .waitingToRestart: return Self.restarting
      case .starting, .stopping: return Self.busy
      }
    case .mainNeedsOwner: return Self.needsOwner
    case .mainDraft: return Self.draftInMain
    // only the Update now headline calls keys typing
    case .mainKeys: return Words(clause: Self.busy.clause, headline: Self.typing.headline)
    case .threadRestartUnderWay, .mainWouldNotRestart: return Self.restarting
    case .backgroundWork, .threadBackgroundWork, .threadProcessListUnreadable: return Self.background
    case .ownerWrote: return Self.typing
    case .setupInUse: return Words(clause: "you are setting up Talos", headline: "Waiting: you are setting up Talos")
    case .draftUnchanged: return Self.draftElsewhere
    case .memoryLow: return Words(clause: "this Mac is low on memory", headline: "Waiting: this Mac is low on memory")
    case .mainUnreadable, .mainBusy, .processListUnreadable, .appNotHealthy, .interruptedListNotSaved, .draftCopyNotKept, .switchedOff,
      .notQuiet, .quietLooks, .draftPartialOrUnreadable, .draftPartial, .draftCannotKeep:
      return Self.busy
    // these carry text from outside this file (a thread's id, the agent list's word), and the words follow what it says
    case .mainActivity, .thread, .unrecognized: return Self.words(reading: logToken)
    }
  }

  private static func words(reading text: String) -> Words {
    let t = text.lowercased()
    if t.contains("background") { return background }
    if t.contains("draft") { return t.hasPrefix("main") ? draftInMain : draftElsewhere }
    if t.contains("wrote") || t.contains("typing") { return typing }
    if t.contains("keys") { return Words(clause: words(readingPastKeys: t).clause, headline: typing.headline) }
    return words(readingPastKeys: t)
  }

  private static func words(readingPastKeys t: String) -> Words {
    if t.contains("owner") { return needsOwner }
    if t.contains("restart") || t.contains("cleaning") { return restarting }
    return busy
  }

  /// The words for the first of a look's reasons; none named reads as busy.
  public static func words(for tokens: [String]) -> Words { tokens.first.map { UpdateWaitReason(logToken: $0).words } ?? busy }
}
