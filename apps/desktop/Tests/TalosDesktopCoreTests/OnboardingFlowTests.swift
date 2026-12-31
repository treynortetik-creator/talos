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
  private var toPhone: [OnboardingFlow.Event] {
    [.getStarted, .downloadDone, .readinessFacts(signedOut), .signInPressed, .signInEnded(success: true, message: nil), .readinessFacts(claudeReady), .startPressed, .agentUp(hasServer: false, thisMacPinned: true)]
  }
  private var toConfirm: [OnboardingFlow.Event] { [
    .getStarted, .downloadDone, .readinessFacts(claudeReady), .startPressed, .agentUp(hasServer: true, thisMacPinned: true), .phoneLinkKnown(true), .choosePhone, .pairLink("https://r.example/enroll#abc"), .pairWords(["amber", "falcon", "river", "stone"]),
  ] }

  @Test func aSetupQuitWhileThingsLoadComesBackToItsQuestion() {
    for (step, open) in [(OnboardingFlow.Step.join, true), (.ready, true), (.readiness, true), (.readiness, false)] {
      let saved = SetupResume(step: step, inviteChoice: open, joined: false)
      let (f, effects) = OnboardingFlow.resumed(saved, configured: false, choseLocalSetup: !open, together: true)
      #expect(f.step == (open ? .join : .readiness) && effects == [.startDownload, .getClaude])
    }
    let pressed = SetupResume(step: .readiness, inviteChoice: true, joined: false)
    #expect(OnboardingFlow.resumed(pressed, configured: true, choseLocalSetup: false, together: true).flow.step == .join, "nothing presses Join")
  }

  @Test func theWordsMatchConfirmsOnceThenConnects() {
    var f = at(toConfirm)
    #expect(f.apply(.wordsMatch) == [.confirmWords])
    #expect(f.pair == .connecting(words: ["amber", "falcon", "river", "stone"]))
    #expect(f.apply(.wordsMatch).isEmpty)  // a second yes writes nothing
    var late = f
    #expect(late.apply(.pairFailed(OnboardingCopy.pairNotYet)).isEmpty && late.apply(.pairConnected) == [.finish], "it came after the minute")
    #expect(f.apply(.pairConnected) == [.finish])
    #expect(f.phoneConnected)
  }

  @Test func theyDontMatchMakesANewCodeAndConnectsNothing() {
    var f = at(toConfirm)
    #expect(f.apply(.wordsDontMatch) == [.declineWords, .startPairing])
    #expect(f.pair == .starting)  // the old code and its words are gone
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

  @Test func backFromPairingCancelsTheCode() {
    var f = at(toConfirm)
    #expect(f.apply(.back) == [.cancelPairing])
    #expect(f.step == .phone)
  }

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
}
