import Testing

@testable import TalosDesktopCore

/// The app updater's skip and wait reasons: the exact text the audit log carries (`why=...`) and the exact words the update window
/// says for it. Both are read by people and by other tests, so neither may drift.
struct UpdateWaitReasonTests {
  static let busy = ("your agent is busy", "Waiting for your agent to finish its turn")
  static let background = ("an agent is running something in the background", "Waiting for background work")
  static let typing = ("you are typing", "Waiting: you are typing")
  static let needsOwner = ("your agent is waiting for you", "Waiting: your agent is waiting for you")
  static let restarting = ("your agent is restarting", "Waiting: your agent is restarting")

  /// (log token, (the quiet wait's clause, Update now's headline))
  static let pinned: [(String, (String, String))] = [
    ("main starting", busy),
    ("main cleaning up", restarting),
    ("main waiting to restart", restarting),
    ("main stopping", busy),
    ("main needs the owner", needsOwner),
    ("main unreadable", busy),
    ("main busy", busy),
    ("main running", busy),
    ("main has a draft", ("a message is waiting to be sent", "Waiting: you have unsent text in your main chat")),
    // typing in an attached client: only Update now's headline calls it typing
    ("main keys", (busy.0, typing.1)),
    ("thread trip being adopted", busy),
    ("thread trip busy", busy),
    ("thread trip starting", busy),
    ("thread trip stopping", busy),
    ("a thread restart is under way", restarting),
    ("background work: sleep (pid 4)", background),
    ("thread background work: zsh (pid 4242)", background),
    ("the process list could not be read", busy),
    // the thread panes' form of the line above
    ("thread background work: the process list could not be read", background),
    ("the owner wrote", typing),
    ("this app is not healthy itself", busy),
    ("Main would not come back from a restart", restarting),
    ("the list of interrupted threads could not be saved", busy),
    ("a copy of the unsent text could not be kept whole", busy),
    ("switched off", busy),
    ("not quiet", busy),
    ("quiet looks", busy),
    ("partial_or_unreadable", busy),
    ("partial", busy),
    ("cannot_keep", busy),
    ("draft unchanged for 2 hours; keeping a copy", ("a message is waiting to be sent", "Waiting: you have unsent text in one of your chats")),
  ]

  /// Text that names a thread or an activity is read for the same words, whatever the name is.
  static let freeText: [(String, (String, String))] = [
    ("thread restart_helper busy", restarting),
    ("thread owner busy", needsOwner),
    ("thread keys starting", (busy.0, typing.1)),
    ("thread drafts busy", ("a message is waiting to be sent", "Waiting: you have unsent text in one of your chats")),
    ("main waiting for the owner", needsOwner),
    ("background work under main", background),
    ("an agent is working", busy),
    ("Draft", ("a message is waiting to be sent", "Waiting: you have unsent text in one of your chats")),
  ]

  static func clause(_ raw: [String]) -> String {
    let d = UpdateStatus.waitingForQuiet(version: "1", why: raw).words.detail
    let head = "Talos 1 is ready, but "
    guard d.hasPrefix(head), let end = d.range(of: ". Talos updates when") else { return d }
    return String(d[d.index(d.startIndex, offsetBy: head.count)..<end.lowerBound])
  }

  static func headline(_ raw: [String]) -> String { UpdateStatus.waitingForTurn(version: "1", why: raw).words.headline }

  @Test func everyReasonKeepsItsWords() {
    for (token, words) in Self.pinned + Self.freeText {
      #expect(Self.clause([token]) == words.0, "\(token)")
      #expect(Self.headline([token]) == words.1, "\(token)")
    }
    #expect(Self.clause([]) == Self.busy.0)
    #expect(Self.headline([]) == Self.busy.1)
  }

  @Test func threadReasonsAreToldFromMains() {
    let theirs: Set = [
      "thread trip being adopted", "thread trip busy", "thread trip starting", "thread trip stopping", "a thread restart is under way",
      "thread background work: zsh (pid 4242)", "thread background work: the process list could not be read", "thread restart_helper busy",
      "thread owner busy", "thread keys starting", "thread drafts busy",
    ]
    for (token, _) in Self.pinned + Self.freeText {
      #expect(AutoUpdate.isThreadReason(token) == theirs.contains(token), "\(token)")
      let named = token.hasPrefix("thread ") && !token.hasPrefix("thread background work")
      #expect(AutoUpdate.threadId(in: token) == (named ? String(token.split(separator: " ")[1]) : nil), "\(token)")
    }
    #expect(AutoUpdate.threadId(in: "thread ") == nil)
    #expect(AutoUpdate.isThreadReason("thread something new") && AutoUpdate.threadId(in: "thread something new") == "something")
  }

  @Test func theNamedReasonsAreTheSameText() {
    #expect(AutoUpdate.mainDraftReason == "main has a draft")
    #expect(AutoUpdate.threadBackgroundReason == "thread background work")
  }

  // MARK: the enum

  /// Every case, with the exact token it writes. `caseName` below has no default, so a new case does not compile until it is named
  /// there, and `everyCaseIsPinned` fails until it is listed here.
  static let cases: [(UpdateWaitReason, String)] = [
    (.mainPhase(.starting), "main starting"), (.mainPhase(.cleaningUp), "main cleaning up"),
    (.mainPhase(.waitingToRestart), "main waiting to restart"), (.mainPhase(.stopping), "main stopping"),
    (.mainNeedsOwner, "main needs the owner"), (.mainUnreadable, "main unreadable"), (.mainBusy, "main busy"),
    (.mainActivity("running"), "main running"), (.mainDraft, "main has a draft"), (.mainKeys, "main keys"),
    (.thread(id: "trip", .beingAdopted), "thread trip being adopted"), (.thread(id: "trip", .busy), "thread trip busy"),
    (.thread(id: "trip", .starting), "thread trip starting"), (.thread(id: "trip", .stopping), "thread trip stopping"),
    (.threadRestartUnderWay, "a thread restart is under way"), (.backgroundWork("sleep (pid 4)"), "background work: sleep (pid 4)"),
    (.threadBackgroundWork("zsh (pid 4242)"), "thread background work: zsh (pid 4242)"),
    (.processListUnreadable, "the process list could not be read"),
    (.threadProcessListUnreadable, "thread background work: the process list could not be read"), (.ownerWrote, "the owner wrote"),
    (.appNotHealthy, "this app is not healthy itself"), (.mainWouldNotRestart, "Main would not come back from a restart"),
    (.interruptedListNotSaved, "the list of interrupted threads could not be saved"),
    (.draftCopyNotKept, "a copy of the unsent text could not be kept whole"), (.switchedOff, "switched off"), (.notQuiet, "not quiet"),
    (.quietLooks, "quiet looks"), (.draftPartialOrUnreadable, "partial_or_unreadable"), (.draftPartial, "partial"),
    (.draftCannotKeep, "cannot_keep"), (.draftUnchanged, "draft unchanged for 2 hours; keeping a copy"),
    (.unrecognized("an agent is working"), "an agent is working"),
  ]

  static func caseName(_ r: UpdateWaitReason) -> String {
    switch r {
    case .mainPhase: return "mainPhase"
    case .mainNeedsOwner: return "mainNeedsOwner"
    case .mainUnreadable: return "mainUnreadable"
    case .mainBusy: return "mainBusy"
    case .mainActivity: return "mainActivity"
    case .mainDraft: return "mainDraft"
    case .mainKeys: return "mainKeys"
    case .thread: return "thread"
    case .threadRestartUnderWay: return "threadRestartUnderWay"
    case .backgroundWork: return "backgroundWork"
    case .threadBackgroundWork: return "threadBackgroundWork"
    case .processListUnreadable: return "processListUnreadable"
    case .threadProcessListUnreadable: return "threadProcessListUnreadable"
    case .ownerWrote: return "ownerWrote"
    case .appNotHealthy: return "appNotHealthy"
    case .mainWouldNotRestart: return "mainWouldNotRestart"
    case .interruptedListNotSaved: return "interruptedListNotSaved"
    case .draftCopyNotKept: return "draftCopyNotKept"
    case .switchedOff: return "switchedOff"
    case .notQuiet: return "notQuiet"
    case .quietLooks: return "quietLooks"
    case .draftPartialOrUnreadable: return "draftPartialOrUnreadable"
    case .draftPartial: return "draftPartial"
    case .draftCannotKeep: return "draftCannotKeep"
    case .draftUnchanged: return "draftUnchanged"
    case .unrecognized: return "unrecognized"
    }
  }

  @Test func everyCaseIsPinned() {
    #expect(Set(Self.cases.map { Self.caseName($0.0) }).count == 26)
    #expect(Set(Self.cases.map(\.1)) == Set(Self.pinned.map(\.0)).union(["an agent is working"]))
    for phase in UpdateWaitReason.MainPhase.allCases { #expect(Self.cases.contains { $0.0 == .mainPhase(phase) }) }
    for hold in UpdateWaitReason.ThreadHold.allCases { #expect(Self.cases.contains { $0.0 == .thread(id: "trip", hold) }) }
  }

  @Test func everyCaseWritesItsTokenReadsItBackAndHasWords() {
    for (reason, token) in Self.cases {
      #expect(reason.logToken == token)
      #expect(UpdateWaitReason(logToken: token) == reason, "\(token)")
      #expect(!reason.words.clause.isEmpty && !reason.words.headline.isEmpty, "\(token)")
      // the case's own words are today's, the same ones its token gets
      #expect(reason.words.clause == Self.clause([token]) && reason.words.headline == Self.headline([token]), "\(token)")
    }
    #expect(Set(Self.cases.map(\.0.logToken)).count == Self.cases.count, "tokens are unique")
  }

  /// A case with a fixed text that is missing from `fixed` would be read back as something else.
  @Test func everyFixedTextIsReadBack() {
    for reason in UpdateWaitReason.fixed { #expect(UpdateWaitReason(logToken: reason.logToken) == reason) }
  }

  /// Text that only looks like a reason is kept as it came.
  @Test func nearMissesKeepTheirText() {
    for text in ["", "thread ", "thread trip", "thread trip asleep", "thread  busy", "thread background workshop", "Draft"] {
      #expect(UpdateWaitReason(logToken: text) == .unrecognized(text), "\(text)")
      #expect(UpdateWaitReason(logToken: text).logToken == text)
    }
  }

  @Test func backgroundWorkUnderAThreadSaysSo() {
    #expect(UpdateWaitReason.backgroundWork("zsh (pid 1)").underThreads.logToken == "thread background work: zsh (pid 1)")
    #expect(UpdateWaitReason.processListUnreadable.underThreads.logToken == "thread background work: the process list could not be read")
    #expect(UpdateWaitReason.mainBusy.underThreads == .mainBusy)
    #expect(UpdateWaitReason.threadBackgroundWork("x").isThreadBackground && UpdateWaitReason.threadProcessListUnreadable.isThreadBackground)
    #expect(!UpdateWaitReason.backgroundWork("x").isThreadBackground)
  }

  @Test func severalReasonsAreOneLogValue() {
    #expect(UpdateWaitReason.logText([.mainBusy, .thread(id: "trip", .busy)]) == "main busy; thread trip busy")
    #expect(UpdateWaitReason.logText([.ownerWrote]) == "the owner wrote")
  }

  /// The audit line `auto_update manifest decision=...` is searched for by people and tools.
  @Test func theManifestDecisionKeepsItsLogWords() {
    let all: [ReleaseManifest.Decision] = [.install, .upToDate, .downgrade, .tooOld, .unknownRunning]
    #expect(all.map(\.rawValue) == ["install", "up_to_date", "downgrade", "too_old", "unknown_running"])
  }
}
