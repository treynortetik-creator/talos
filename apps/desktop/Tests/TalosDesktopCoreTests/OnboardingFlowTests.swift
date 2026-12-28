import Foundation
import Testing

@testable import TalosDesktopCore

/// The new first-run screens as a state machine: each step, each skip, the offline screen, and the four words.
@Suite("Onboarding flow")
struct OnboardingFlowTests {
  private func at(_ events: [OnboardingFlow.Event]) -> OnboardingFlow {
    var f = OnboardingFlow()
    for e in events { f.apply(e) }
    return f
  }

  private let signedOut = ReadyFacts(claude: .init(found: true, version: "2.2.0", tooOld: false), account: .init(signedIn: false))
  private let claudeReady = ReadyFacts(claude: .init(found: true, version: "2.2.0", tooOld: false), account: .init(signedIn: true))
  private var toSignIn: [OnboardingFlow.Event] { [.getStarted, .downloadProgress(pct: 50), .downloadDone, .readinessFacts(signedOut)] }
  private var toPhone: [OnboardingFlow.Event] {
    [.getStarted, .downloadDone, .readinessFacts(signedOut), .signInPressed, .signInEnded(success: true, message: nil), .readinessFacts(claudeReady), .startPressed, .agentUp(hasServer: false, thisMacPinned: true)]
  }
  private var toConfirm: [OnboardingFlow.Event] { [
    .getStarted, .downloadDone, .readinessFacts(claudeReady), .startPressed, .agentUp(hasServer: true, thisMacPinned: true), .phoneLinkKnown(true), .choosePhone, .pairLink("https://r.example/enroll#abc"), .pairWords(["amber", "falcon", "river", "stone"]),
  ] }

  // MARK: closing the window on the phone step

  @Test func aCodeThatRunsOutMakesWayForTheNextOne() {
    var f = at(Array(toConfirm.prefix(toConfirm.count - 1)))
    let end = Date(timeIntervalSince1970: 1_000_000)
    f.apply(.pairExpires(end))
    #expect(f.pairExpires == end)
    f.apply(.pairExpires(nil))
    #expect(f.pair == .starting && f.pairExpires == nil)
    f.apply(.pairLink("https://r.example/enroll#new"))
    f.apply(.pairLink("https://r.example/enroll#new&fp=x"))  // the part the Talos phone app needs is read a moment later
    #expect(f.pair == .scan(link: "https://r.example/enroll#new&fp=x"))
  }

  /// The owner said the words match: the connection is finishing and the enroll child must not be cancelled (it has the answer to write),
  /// so the flow stays where the connection's end will find it.
  @Test func closingSetupAfterTheWordsWereConfirmedLeavesTheConnectionToFinish() {
    var f = at(toConfirm + [.wordsMatch])
    #expect(f.pair == .connecting)
    #expect(f.closedMidPairing() == [.cancelPairing])
    #expect(f.step == .pair && f.pair == .connecting)
    #expect(f.apply(.pairConnected) == [.finish] && f.step == .hello && f.phoneConnected)
  }

  @Test func getStartedBeginsTheDownloadOnce() {
    var f = OnboardingFlow()
    #expect(f.apply(.getStarted) == [.startDownload])
    #expect(f.step == .ready)
    #expect(f.apply(.getStarted).isEmpty)  // a second press starts nothing
  }

  // MARK: Talos's code and Claude load behind the invite and the sign-in

  @Test func theSignInOpensWhileTalosLoadsAndTheInviteWaitsForIt() {
    var f = OnboardingFlow(needsInviteChoice: true, together: true)
    #expect(f.apply(.getStarted) == [.startDownload, .getClaude] && f.step == .join && f.loading)
    f.apply(.downloadProgress(pct: 40))
    #expect(f.apply(.inviteTaken).isEmpty && f.step == .readiness)
    #expect(f.loadingLine == OnboardingCopy.loadingThenInvite(pct: 40))
    #expect(f.apply(.claudeIsHere(signedIn: false)) == [.startSignIn] && f.signIn == .waiting)
    f.apply(.downloadOffline)
    #expect(f.step == .readiness, "never in the middle of a sign-in")
    #expect(f.apply(.signInEnded(success: true, message: nil)).isEmpty && f.step == .ready && f.download == .offline(pct: 40))
    #expect(f.apply(.tryAgain) == [.startDownload, .getClaude] && f.step == .readiness, "back where it was")
    #expect(f.apply(.startPressed).isEmpty)
    #expect(f.apply(.downloadDone) == [.joinNow, .checkReadiness])
    f.apply(.readinessFacts(claudeReady))
    #expect(f.apply(.startPressed).isEmpty, "the invite is still being used")
    var refused = f
    refused.apply(.joinNeedsYou)
    #expect(refused.step == .join && refused.apply(.withoutInvite) == [.checkReadiness])
    #expect(f.apply(.joinDone) == [.checkReadiness] && f.joinedDuringSetup)
    #expect(f.apply(.startPressed) == [.startAgent])
  }

  @Test func theNumberMovesWithClaudesDownloadWhileTalossOwnStands() {
    var f = OnboardingFlow(together: true)
    f.apply(.getStarted)
    f.apply(.downloadProgress(pct: 10))
    var meter = ClaudeLoad.Meter()
    func load(_ mb: Int, at: Double, again: Bool = false) -> ClaudeLoad {
      let p = DownloadProgress(received: mb * 1_000_000, total: 120_000_000)
      return ClaudeLoad(bytes: p, left: meter.left(p, now: at), again: again)
    }
    f.apply(.claudeLoads(load(28, at: 0)))
    f.apply(.claudeLoads(load(30, at: 5)))
    #expect(f.shownPct == 14 && f.claudeLine == "Loading Claude: 30 of 120 MB. About 4 minutes left.")
    f.apply(.claudeLoads(load(1, at: 6, again: true)))
    #expect(f.shownPct == 14 && f.claudeLine?.contains("start again") == true && f.claudeLine?.contains("left") == false)
  }

  @Test func aSetupQuitWhileThingsLoadComesBackToItsQuestion() {
    for (step, open) in [(OnboardingFlow.Step.join, true), (.ready, true), (.readiness, true), (.readiness, false)] {
      let saved = SetupResume(step: step, inviteChoice: open, joined: false)
      let (f, effects) = OnboardingFlow.resumed(saved, configured: false, choseLocalSetup: !open, together: true)
      #expect(f.step == (open ? .join : .readiness) && effects == [.startDownload, .getClaude])
    }
    let pressed = SetupResume(step: .readiness, inviteChoice: true, joined: false)
    #expect(OnboardingFlow.resumed(pressed, configured: true, choseLocalSetup: false, together: true).flow.step == .join, "nothing presses Join")
  }

  // MARK: skips

  @Test func toolsMissingShowAskingThenInstallingThenCarryOn() {
    var f = at([.getStarted])
    f.apply(.toolsAsked)
    #expect(f.step == .appleTools)
    #expect(f.tools == .asking)
    #expect(f.stepNumber == 1)  // still step one: the bar does not move
    f.apply(.toolsInstalling(pct: 40))
    #expect(f.tools == .installing(pct: 40))
    f.apply(.toolsInstalling(pct: nil))
    #expect(f.tools == .installing(pct: nil))  // no progress from the system: no made-up number
    f.apply(.toolsDone)
    #expect(f.step == .ready)  // carried on by itself
  }

  @Test func justThisMacSkipsPairingAndFinishes() {
    var f = at(toPhone)
    #expect(f.step == .phone)
    let effects = f.apply(.chooseThisMacOnly)
    #expect(f.step == .hello && effects == [.finish])
    #expect(!f.phoneConnected)
  }

  @Test func keepAwakeIsAskedOnceForAnAgentFromACopyAndAgainAfterARestartUntilAnswered() {
    var (f, effects) = OnboardingFlow.resumed(SetupResume(step: .awake, inviteChoice: false, joined: true), configured: true, choseLocalSetup: false, restored: true)
    #expect(f.step == .awake && f.stepNumber == 3 && effects == [.startAgent])
    f.apply(.agentUp(hasServer: true, thisMacPinned: true))
    f.apply(.back)
    #expect(f.step == .broughtBack)
    f.apply(.broughtBackSeen)
    #expect(f.apply(.keepAwake(true)) == [.keepAwake(true), .finish])
    #expect(f.apply(.keepAwake(false)).isEmpty && f.step == .hello, "a second press changes nothing")
  }

  @Test func aFailedStartAtTheQuestionGoesBackToStartWithTheReason() {
    let saved = SetupResume(step: .awake, inviteChoice: false, joined: false)
    var f = OnboardingFlow.resumed(saved, configured: true, choseLocalSetup: false).flow
    #expect(f.apply(.keepAwake(true)).isEmpty && f.step == .awake, "no answer while Talos is still starting")
    #expect(f.apply(.agentFailed("no")) == [.checkReadiness])
    #expect(f.step == .readiness && f.start == .failed("no"))
    var up = OnboardingFlow.resumed(saved, configured: true, choseLocalSetup: false).flow
    up.apply(.agentUp(hasServer: true, thisMacPinned: true))
    #expect(up.apply(.keepAwake(true)) == [.keepAwake(true), .finish])
    #expect(OnboardingFlow.answersQuestion(mouseClicks: nil) && !OnboardingFlow.answersQuestion(mouseClicks: 2))
  }

  @Test func anExistingInstallSkipsOnboarding() {
    #expect(!OnboardingFlow.isNeeded(configured: true))
    #expect(OnboardingFlow.isNeeded(configured: false))
    // an existing install has no in-progress marker, so it stays out; a cut-short setup comes back
    #expect(!OnboardingMarker.isNeeded(configured: true, pending: false))
    #expect(OnboardingMarker.isNeeded(configured: true, pending: true))
    #expect(OnboardingMarker.isNeeded(configured: false, pending: false))
  }

  // MARK: sign-in

  @Test func backFromReadinessCancelsAWaitingLogin() {
    var f = at(toSignIn)
    f.apply(.signInPressed)
    #expect(f.apply(.back) == [.cancelSignIn])
    #expect(f.step == .ready)
    #expect(f.continueLit)  // the ready screen is done: Continue is lit
    f.apply(.continuePressed)
    #expect(f.step == .readiness)
  }

  // MARK: offline

  @Test func aLateProgressReportNeverUndoesAStop() {
    var f = at([.getStarted, .downloadProgress(pct: 40), .downloadOffline])
    #expect(f.download == .offline(pct: 40) && f.step == .ready, "offline pauses where it was")
    f.apply(.downloadProgress(pct: 45))  // the report was in flight when the stop landed
    f.apply(.toolsAsked)
    #expect(f.download == .offline(pct: 40))
    #expect(f.step == .ready)
    var g = at([.getStarted, .downloadFailed(.download(log: "x"))])
    g.apply(.downloadProgress(pct: 90))
    if case .failed = g.download {} else { Issue.record("a late report flipped a failure back to running") }
    var h = at([.getStarted, .downloadDone])
    h.apply(.downloadProgress(pct: 10))
    h.apply(.toolsAsked)
    #expect(h.step == .readiness)
  }

  // MARK: the four words

  @Test func theFourWordsAppearOnlyAfterTheCode() {
    var f = at(toPhone + [.phoneLinkKnown(true), .choosePhone])
    f.apply(.pairWords(["a", "b", "c", "d"]))  // words with no code yet: ignored
    #expect(f.pair == .starting)
    f.apply(.pairLink("https://r.example/enroll#abc"))
    f.apply(.pairWords(["amber", "falcon", "river", "stone"]))
    #expect(f.pair == .confirm(link: "https://r.example/enroll#abc", words: ["amber", "falcon", "river", "stone"]))
  }

  @Test func theWordsMatchConfirmsOnceThenConnects() {
    var f = at(toConfirm)
    #expect(f.apply(.wordsMatch) == [.confirmWords])
    #expect(f.pair == .connecting)
    #expect(f.apply(.wordsMatch).isEmpty)  // a second yes writes nothing
    #expect(f.apply(.pairConnected) == [.finish])
    #expect(f.phoneConnected)
  }

  /// A phone paired before proves its key and is asked nothing, so setup goes on from the code itself.
  @Test func aPhoneThatSignedInAgainConnectsWithNoWords() {
    var f = at(toPhone + [.phoneLinkKnown(true), .choosePhone, .pairLink("https://relay.example.com/enroll#X")])
    #expect(f.apply(.pairSignedInAgain) == [.finish])
    #expect(f.step == .hello && f.phoneConnected)
    var early = at(toPhone + [.phoneLinkKnown(true), .choosePhone])  // no code was shown yet: nothing can have used it
    #expect(early.apply(.pairSignedInAgain).isEmpty && !early.phoneConnected)
  }

  @Test func theyDontMatchMakesANewCodeAndConnectsNothing() {
    var f = at(toConfirm)
    let effects = f.apply(.wordsDontMatch)
    #expect(effects == [.declineWords, .startPairing])
    #expect(!effects.contains(.confirmWords))
    #expect(!effects.contains(.finish))
    #expect(f.step == .pair)
    #expect(f.pair == .starting)  // the old code and its words are gone
    #expect(!f.phoneConnected)
    // a late "connected" from the cancelled run must not connect anything
    #expect(f.apply(.pairConnected).isEmpty)
    #expect(f.step == .pair)
    #expect(!f.phoneConnected)
  }

  @Test func aYesOrNoCountsOnlyWithAllFourWordsOnScreen() {
    var f = at(toPhone + [.phoneLinkKnown(true), .choosePhone])
    #expect(f.apply(.wordsDontMatch).isEmpty)  // no question open: nothing to decline
    #expect(f.apply(.wordsMatch).isEmpty)  // and nothing to confirm
    var g = at(toConfirm)
    #expect(g.apply(.pairConnected).isEmpty && g.step == .pair && !g.phoneConnected, "connected before a yes is ignored")
    g.apply(.pairWords(["amber", "falcon"]))
    if case .confirm(_, let w) = g.pair { #expect(w.count == 4) } else { Issue.record("an incomplete list left confirm") }
  }

  @Test func aFailedPairingOffersTryAgainWithANewCode() {
    var f = at(toConfirm)
    f.apply(.pairFailed("no"))
    #expect(f.pair == .failed("no"))
    #expect(f.retryPairing() == [.startPairing])
    #expect(f.pair == .starting)
    #expect(f.retryPairing().isEmpty)
  }

  @Test func backFromPairingCancelsTheCode() {
    var f = at(toConfirm)
    #expect(f.apply(.back) == [.cancelPairing])
    #expect(f.step == .phone)
  }

  // MARK: pieces

  @Test func theHelloRequestIsWrittenPrivateAndWhole() throws {
    let home = NSTemporaryDirectory() + "talos-ob-test-" + UUID().uuidString
    defer { try? FileManager.default.removeItem(atPath: home) }
    #expect(FirstHello.writeRequest(talosHome: home, phoneConnected: false))
    let path = FirstHello.requestPath(talosHome: home)
    let mode = try #require(try FileManager.default.attributesOfItem(atPath: path)[.posixPermissions] as? NSNumber).intValue
    #expect(mode == 0o600)
    let dir = try #require(try FileManager.default.attributesOfItem(atPath: home + "/onboarding")[.posixPermissions] as? NSNumber).intValue
    #expect(dir == 0o700)
    let left = try FileManager.default.contentsOfDirectory(atPath: home + "/onboarding")
    #expect(left == ["hello.json"])  // no temporary file left behind
  }

  // MARK: the hello stays pending until the bridge takes it

  @Test func helloIsAskedWhenTheConnectionIsUpAndDoneWhenTheRequestIsTaken() {
    let p = HelloDelivery.Pending(phoneConnected: false)
    #expect(HelloDelivery.next(p, bridgeUp: false, requestExists: false, now: 100) == .nothing)  // not up: keep it pending
    #expect(HelloDelivery.next(p, bridgeUp: true, requestExists: false, now: 100) == .write(phoneConnected: false))
    let written = HelloDelivery.Pending(phoneConnected: false, writtenAt: 100)
    #expect(HelloDelivery.next(written, bridgeUp: true, requestExists: true, now: 200) == .nothing)  // waiting for the bridge
    #expect(HelloDelivery.next(written, bridgeUp: true, requestExists: false, now: 200) == .done)  // the bridge took it
    #expect(HelloDelivery.next(written, bridgeUp: true, requestExists: true, now: 100 + 9 * 60) == .write(phoneConnected: false))  // too old to be read
    #expect(HelloDelivery.next(nil, bridgeUp: true, requestExists: false, now: 1) == .nothing)
  }

  @Test func helloRetriesAcrossLaunchesUntilSentOnce() {
    let home = NSTemporaryDirectory() + "talos-ob-test-" + UUID().uuidString
    let talos = NSTemporaryDirectory() + "talos-ob-test-" + UUID().uuidString
    defer {
      try? FileManager.default.removeItem(atPath: home)
      try? FileManager.default.removeItem(atPath: talos)
    }
    HelloDelivery.save(.init(phoneConnected: true), home: home)
    #expect(HelloDelivery.tick(home: home, talosHome: talos, bridgeUp: false) == .nothing)  // bridge not up at the end of setup
    #expect(!FileManager.default.fileExists(atPath: FirstHello.requestPath(talosHome: talos)))
    #expect(HelloDelivery.read(home: home) != nil)  // still pending (a quit and relaunch finds it)
    #expect(HelloDelivery.tick(home: home, talosHome: talos, bridgeUp: true) == .write(phoneConnected: true))
    #expect(FileManager.default.fileExists(atPath: FirstHello.requestPath(talosHome: talos)))
    #expect(HelloDelivery.tick(home: home, talosHome: talos, bridgeUp: true) == .nothing)
    try? FileManager.default.removeItem(atPath: FirstHello.requestPath(talosHome: talos))  // what the bridge does when it takes it
    #expect(HelloDelivery.tick(home: home, talosHome: talos, bridgeUp: true) == .done)
    #expect(HelloDelivery.read(home: home) == nil)  // sent once: never asked again
    #expect(HelloDelivery.tick(home: home, talosHome: talos, bridgeUp: true) == .nothing)
  }

  // MARK: the launch rule and the marker

  @Test func theLaunchRulePrefersConfiguredOverTheMarker() {
    #expect(OnboardingLaunch.shouldOpen(configured: false, pending: false, shownThisRun: false))  // fresh Mac
    #expect(!OnboardingLaunch.shouldOpen(configured: true, pending: false, shownThisRun: false))  // an existing install
    #expect(OnboardingLaunch.shouldOpen(configured: true, pending: true, shownThisRun: false))  // a setup cut short
    #expect(!OnboardingLaunch.shouldOpen(configured: false, pending: true, shownThisRun: true))  // once per launch
  }

  @Test func aSetupDoneAnotherWayClearsTheMarkerButTheFlowsOwnConfigDoesNot() {
    let home = NSTemporaryDirectory() + "talos-ob-test-" + UUID().uuidString
    defer { try? FileManager.default.removeItem(atPath: home) }
    OnboardingMarker.set(home: home)
    OnboardingLaunch.settle(configured: true, flowActive: true, home: home)  // the new screens made the folder: still going
    #expect(OnboardingMarker.isPending(home: home))
    OnboardingLaunch.settle(configured: false, flowActive: false, home: home)
    #expect(OnboardingMarker.isPending(home: home))  // not set up: nothing to settle
    OnboardingLaunch.settle(configured: true, flowActive: false, home: home)  // the Advanced route finished
    #expect(!OnboardingMarker.isPending(home: home))
    #expect(!OnboardingLaunch.shouldOpen(configured: true, pending: OnboardingMarker.isPending(home: home), shownThisRun: false))
  }

  @Test func aSetupTheOwnerClosedOnPurposeIsNotOpenedAgainByLaunchButACrashedOneIs() {
    let home = NSTemporaryDirectory() + "talos-ob-test-" + UUID().uuidString
    defer { try? FileManager.default.removeItem(atPath: home) }
    #expect(!OnboardingDismissal.isSet(home: home))
    // a crash mid-setup: the marker is there, nothing says it was closed on purpose
    #expect(OnboardingLaunch.shouldOpen(configured: true, pending: true, shownThisRun: false, dismissed: OnboardingDismissal.isSet(home: home)))
    OnboardingDismissal.set(home: home)  // the close button
    #expect(!OnboardingLaunch.shouldOpen(configured: false, pending: false, shownThisRun: false, dismissed: OnboardingDismissal.isSet(home: home)))
    #expect(!OnboardingLaunch.shouldOpen(configured: true, pending: true, shownThisRun: false, dismissed: OnboardingDismissal.isSet(home: home)))
    OnboardingDismissal.clear(home: home)  // the menu opened it again
    #expect(OnboardingLaunch.shouldOpen(configured: false, pending: false, shownThisRun: false, dismissed: OnboardingDismissal.isSet(home: home)))
  }

  // MARK: a stop that needs the owner's choice

  @Test func anOlderFolderStopOffersUpdateItWhichRunsTheUpdateOnce() {
    let u = FolderUpdate(dir: "/h/agent-a")
    var f = at([.getStarted, .downloadProgress(pct: 80), .downloadFailed(.folderNeedsUpdate(u, log: ""))])
    #expect(!f.isActive, "a stop that needs a choice is not work going on")
    #expect(f.apply(.updateFolderPressed) == [.updateFolder(dir: "/h/agent-a")])
    #expect(f.download == .running(pct: 80))
    #expect(f.apply(.updateFolderPressed).isEmpty, "pressed again while it runs: nothing starts twice")
    f.apply(.downloadFailed(.updateFailed(dir: "/h/agent-a", why: nil, log: "")))
    guard case .failed(let pct, let failure) = f.download else { Issue.record("not back on a categorised stop"); return }
    #expect(pct == 80 && failure.kind == .updateFailed)
    f.apply(.downloadDone)
    #expect(f.download == .done)
  }

  @Test func aStopThatNeedsAChoiceTriesAgainOnlyWhenTheOwnerPressesIt() {
    var f = at([.getStarted, .downloadProgress(pct: 50), .downloadFailed(.folderRefused(dir: "/h/a", log: ""))])
    #expect(f.apply(.tryAgain) == [.startDownload])
    #expect(f.download == .running(pct: 50))
  }

  private func atThisMac() -> OnboardingFlow {
    var f = OnboardingFlow()
    let facts = ReadyFacts(claude: .init(found: true, version: "2.2.0", tooOld: false), account: .init(signedIn: true))
    for e in [OnboardingFlow.Event.getStarted, .downloadDone, .readinessFacts(facts), .startPressed] { f.apply(e) }
    #expect(f.apply(.agentUp(hasServer: true, thisMacPinned: false)) == [.offerMacConnect])
    return f
  }

  @Test func thisMacWaitsForThePressAndTakesOne() {
    var f = atThisMac()
    #expect(f.mac == .offer && !f.macNeedsWords)
    #expect(f.apply(.macNeedsWords).isEmpty, "no words before the press")
    #expect(f.apply(.macTryAgain).isEmpty, "nothing runs before the press")
    #expect(f.apply(.connectMacPressed) == [.connectMac])
    #expect(f.mac == .connecting)
    #expect(f.apply(.connectMacPressed).isEmpty)
    #expect(f.apply(.macPaired).isEmpty && f.step == .phone)
  }

  @Test func theFourWordsFollowATryThatDidNotPair() {
    var f = atThisMac()
    f.apply(.connectMacPressed)
    #expect(f.apply(.macNeedsWords) == [.startMacPairing])
    #expect(f.mac == .working && f.macNeedsWords)
    #expect(f.apply(.connectMacPressed).isEmpty, "never a second try")
    var chosen = atThisMac()
    #expect(chosen.apply(.wordsInsteadPressed) == [.startMacPairing])
    #expect(chosen.mac == .working && !chosen.macNeedsWords)
  }
}
