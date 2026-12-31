import AppKit
import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

@testable import TalosDesktop

@Suite("Onboarding readiness coordinator", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
@MainActor
struct OnboardingReadinessGuiTests {
  private let base = OnboardingCoordinatorGuiTests()

  private func fakeClaude(_ dir: String) throws -> String {
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    writeScript(dir + "/claude", """
      #!/bin/bash
      if [ "$1" = auth ] && [ "$2" = status ]; then echo '{"loggedIn": false}'; exit 1; fi
      if [ "$1" = auth ] && [ "$2" = login ]; then
        echo 'Open https://claude.ai/oauth/authorize?x=1 to sign in'
        printf 'Paste code here if prompted > '
        read -r c; [ "$c" = BAD ] && exit 1; echo "$c" > '\(dir)/code'; exec sleep 60
      fi
      exit 0
      """)
    return dir + "/claude"
  }

  @Test func onTheSdkANullAnswerKeepsPollingAndNeverCountsAsSignedIn() async throws {
    let dir = base.home()
    defer { try? FileManager.default.removeItem(atPath: dir) }
    let claude = try fakeClaude(dir)
    var waitingForStatus = false
    var signedIn: Bool?
    let signIn = ClaudeSignInCoordinator()
    let (co, _, _, h) = base.make(
      provisions: [.ok], signedIn: false, signIn: signIn, claude: claude, autoStart: false, sdk: true, pollLimit: 10, settledPoll: 60,
      factsOverride: {
        guard FileManager.default.fileExists(atPath: dir + "/code") else { return .fake(signedIn: false) }
        waitingForStatus = true
        return .fake(signedIn: signedIn)
      })
    defer { try? FileManager.default.removeItem(atPath: h) }
    co.send(.getStarted)
    #expect(await pumpUntil(3) { co.flow.step == .readiness && co.flow.claude == .signIn })
    co.actions.signIn()
    #expect(await pumpUntil(10) { co.extras.signInWantsCode })
    co.windowClosed()
    co.windowOpened()
    #expect(co.flow.signIn != .waiting, "the window's sign-in was cancelled with it")
    #expect(await pumpUntil(5) { !signIn.isRunning })  // the cancelled sign-in has ended
    co.actions.signIn()
    #expect(await pumpUntil(10) { co.extras.signInWantsCode })
    co.actions.submitCode("BAD")
    #expect(await pumpUntil(8) { co.flow.signIn == .failed(OnboardingCopy.signInNotYet) }, "a refused code is told before the poll's limit")
    co.actions.signIn()
    #expect(await pumpUntil(10) { co.extras.signInWantsCode })
    co.actions.submitCode("ABC")
    try #require(await pumpUntil(5) { waitingForStatus })
    #expect(!co.flow.startEnabled)
    signedIn = true
    #expect(await pumpUntil(10) { co.flow.signIn == .idle && co.flow.claude == .ready })
    #expect(co.flow.signInProven && co.flow.step == .readiness)
  }
}
