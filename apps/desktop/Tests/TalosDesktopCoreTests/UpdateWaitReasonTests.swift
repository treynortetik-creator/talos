import Testing

@testable import TalosDesktopCore

/// The app updater's skip and wait reasons: the token the audit log carries (`why=...`), read back into the same reason.
struct UpdateWaitReasonTests {
  @Test func threadReasonsAreToldFromMains() {
    let theirs = [
      "thread trip being adopted", "thread trip busy", "thread trip starting", "thread trip stopping", "a thread restart is under way",
      "thread background work: zsh (pid 4242)", "thread background work: the process list could not be read", "thread restart_helper busy",
      "thread owner busy", "thread keys starting", "thread drafts busy",
    ]
    let mains = ["main starting", "main has a draft", "main keys", "main busy", "background work: sleep (pid 4)", "background work under main"]
    for token in theirs + mains {
      #expect(AutoUpdate.isThreadReason(token) == theirs.contains(token), "\(token)")
      let named = token.hasPrefix("thread ") && !token.hasPrefix("thread background work")
      #expect(AutoUpdate.threadId(in: token) == (named ? String(token.split(separator: " ")[1]) : nil), "\(token)")
    }
    #expect(AutoUpdate.threadId(in: "thread ") == nil)
    #expect(AutoUpdate.isThreadReason("thread something new") && AutoUpdate.threadId(in: "thread something new") == "something")
  }

  // MARK: the enum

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
    (.threadProcessListUnreadable, "thread background work: the process list could not be read"), (.ownerWrote, "the owner wrote"), (.setupInUse, "setup is in use"),
    (.appNotHealthy, "this app is not healthy itself"), (.mainWouldNotRestart, "Main would not come back from a restart"),
    (.interruptedListNotSaved, "the list of interrupted threads could not be saved"),
    (.draftCopyNotKept, "a copy of the unsent text could not be kept whole"), (.switchedOff, "switched off"), (.notQuiet, "not quiet"),
    (.quietLooks, "quiet looks"), (.draftPartialOrUnreadable, "partial_or_unreadable"), (.draftPartial, "partial"),
    (.draftCannotKeep, "cannot_keep"), (.draftUnchanged, "draft unchanged for 2 hours; keeping a copy"),
    (.unrecognized("an agent is working"), "an agent is working"),
  ]

  @Test func everyReasonWritesItsTokenReadsItBackAndHasWords() {
    for (reason, token) in Self.cases {
      #expect(reason.logToken == token)
      #expect(UpdateWaitReason(logToken: token) == reason, "\(token)")
      #expect(!reason.words.clause.isEmpty && !reason.words.headline.isEmpty, "\(token)")
    }
  }
}
