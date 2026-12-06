import AppKit
import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

@testable import TalosDesktop

/// The readiness screen's coordinator: the Claude row from `ready --json`, the install button, and the two ways a sign-in ends. Nothing here
/// starts a real claude (a script stands in), opens a browser or touches the network.
@Suite("Onboarding readiness coordinator", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
@MainActor
struct OnboardingReadinessGuiTests {
  private let base = OnboardingCoordinatorGuiTests()

  /// A login that prints the sign-in page and a code prompt, takes one line (written to `code`), and ends with exit 0. `auth status` always
  /// says signed out, so only `ready --json` (the facts) can say otherwise.
  private func fakeClaude(_ dir: String) throws -> String {
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    writeScript(dir + "/claude", """
      #!/bin/bash
      if [ "$1" = auth ] && [ "$2" = status ]; then echo '{"loggedIn": false}'; exit 1; fi
      if [ "$1" = auth ] && [ "$2" = login ]; then
        echo 'Open https://claude.ai/oauth/authorize?x=1 to sign in'
        printf 'Paste code here if prompted > '
        read -r c; echo "$c" > '\(dir)/code'; exit 0
      fi
      exit 0
      """)
    return dir + "/claude"
  }

  private func atSignIn(sdk: Bool, pollLimit: TimeInterval = 1, facts: @escaping @MainActor (_ codeSent: Bool, _ read: Int) -> ReadyFacts?) async throws
    -> (OnboardingCoordinator, Counts, String)
  {
    let dir = base.home()
    let claude = try fakeClaude(dir)
    var reads = 0
    let (co, _, c, h) = base.make(
      provisions: [.ok], signedIn: false, claude: claude, autoStart: false, sdk: sdk, pollLimit: pollLimit, settledPoll: 60,
      factsOverride: {
        let sent = FileManager.default.fileExists(atPath: dir + "/code")
        if sent { reads += 1 }
        return facts(sent, reads)
      })
    co.send(.getStarted)
    #expect(await pumpUntil(3) { co.flow.step == .readiness && co.flow.claude == .signIn })
    co.actions.signIn()
    #expect(co.flow.signIn == .waiting)
    #expect(await pumpUntil(10) { co.extras.signInWantsCode })
    co.actions.submitCode("ABC")
    return (co, c, dir + "|" + h)
  }

  // MARK: O3: sign-in on the SDK reads ready --json

  @Test func onTheSdkTheSignInEndsWhenReadyJsonSaysSignedInEvenThoughTheLoginScreenNeverDid() async throws {
    let (co, _, dirs) = try await atSignIn(sdk: true) { sent, _ in .fake(signedIn: sent) }
    defer { for d in dirs.split(separator: "|") { try? FileManager.default.removeItem(atPath: String(d)) } }
    #expect(await pumpUntil(10) { co.flow.claude == .ready && co.flow.signIn == .idle })
    #expect(co.flow.startEnabled)
    #expect(co.flow.step == .readiness, "Start still waits for the owner's press")
  }

  @Test func onTheSdkANullAnswerKeepsPollingAndNeverCountsAsSignedIn() async throws {
    let (co, c, dirs) = try await atSignIn(sdk: true) { sent, read in sent ? .fake(signedIn: read >= 4 ? true : nil) : .fake(signedIn: false) }
    defer { for d in dirs.split(separator: "|") { try? FileManager.default.removeItem(atPath: String(d)) } }
    await pump(0.12)
    #expect(await pumpUntil(10) { co.flow.signIn == .idle && co.flow.claude == .ready })
    #expect(c.factReads >= 4, "it looked several times before it believed it")
  }

  @Test func onTheSdkASignInThatNeverShowsSignedInTimesOutWithPlainWords() async throws {
    let (co, c, dirs) = try await atSignIn(sdk: true) { _, _ in .fake(signedIn: false) }
    defer { for d in dirs.split(separator: "|") { try? FileManager.default.removeItem(atPath: String(d)) } }
    #expect(await pumpUntil(10) { if case .failed = co.flow.signIn { return true } else { return false } })
    #expect(co.flow.signIn == .failed(OnboardingCopy.signInNotYet))
    #expect(co.flow.claude == .signIn && !co.flow.startEnabled)
    #expect(c.factReads >= 3, "it polled until the limit, not once")
  }

  /// On the SDK a login that ended is not a failure by itself: only the facts (or the time limit) end the wait. `auth status` says signed out
  /// here, which on the terminal runtime ends the try the moment the login ends.
  @Test func onTheSdkALoginThatEndedWithoutSigningInIsNotAnInstantFailure() async throws {
    let (co, _, dirs) = try await atSignIn(sdk: true, pollLimit: 4) { _, _ in .fake(signedIn: false) }
    defer { for d in dirs.split(separator: "|") { try? FileManager.default.removeItem(atPath: String(d)) } }
    await pump(1.2)  // the login ended long ago (it exits as soon as it has the code)
    #expect(co.flow.signIn == .waiting)
    #expect(await pumpUntil(10) { co.flow.signIn == .failed(OnboardingCopy.signInNotYet) })
  }

  /// The control: the terminal runtime still reads the login's own screen, so the same login ending ends the try at once.
  @Test func onTheTerminalRuntimeTheLoginScreenStillDecides() async throws {
    let (co, _, dirs) = try await atSignIn(sdk: false, pollLimit: 60) { _, _ in .fake(signedIn: false) }
    defer { for d in dirs.split(separator: "|") { try? FileManager.default.removeItem(atPath: String(d)) } }
    #expect(await pumpUntil(10) { co.flow.signIn == .failed(OnboardingCopy.signInNotYet) })
  }

  // MARK: the Claude row and Start

  @Test func startDoesNothingUntilTheClaudeRowIsReady() async throws {
    let (co, _, c, h) = base.make(provisions: [.ok], signedIn: false, autoStart: false)
    defer { try? FileManager.default.removeItem(atPath: h) }
    co.send(.getStarted)
    #expect(await pumpUntil(3) { co.flow.step == .readiness && co.flow.claude == .signIn })
    co.actions.startTalos()
    await pump(0.2)
    #expect(c.agentStarts == 0 && co.flow.start == .idle)
    c.facts = .fake()  // signed in somewhere else: the screen keeps looking, slowly, and notices
    #expect(await pumpUntil(5) { co.flow.claude == .ready })
    co.actions.startTalos()
    #expect(await pumpUntil(3) { co.flow.step == .phone })
    #expect(c.agentStarts == 1)
  }

  @Test func noDataIsCheckingAndKeepsLooking() async throws {
    let (co, _, c, h) = base.make(provisions: [.ok], signedIn: true, autoStart: false)
    defer { try? FileManager.default.removeItem(atPath: h) }
    c.facts = nil
    co.send(.getStarted)
    #expect(await pumpUntil(3) { co.flow.step == .readiness })
    await pump(0.3)
    #expect(co.flow.claude == .checking && !co.flow.startEnabled)
    #expect(c.factReads >= 3, "it asks again while there is no answer")
    c.facts = .fake()
    #expect(await pumpUntil(3) { co.flow.claude == .ready })
  }

  @Test func aCheckThatNeverAnswersSaysSoThenStopsAskingUntilTryAgain() async throws {
    let (co, _, c, h) = base.make(provisions: [.ok], signedIn: true, autoStart: false, readFailLimit: 0.4)
    defer { try? FileManager.default.removeItem(atPath: h) }
    c.facts = nil
    co.send(.getStarted)
    #expect(await pumpUntil(5) { co.flow.readFailed })
    #expect(co.flow.readinessRows[0].detail == OnboardingCopy.rowUnreadable && !co.flow.startEnabled)
    let reads = c.factReads
    await pump(0.4)
    #expect(c.factReads == reads, "it stopped asking")
    c.facts = .fake()
    co.actions.retryReadiness()
    #expect(await pumpUntil(3) { co.flow.claude == .ready && !co.flow.readFailed })
  }

  @Test func backIsIgnoredWhileTalosStarts() async throws {
    let (co, _, c, h) = base.make(provisions: [.ok], signedIn: true, autoStart: false)
    defer { try? FileManager.default.removeItem(atPath: h) }
    c.startHeld = true
    co.send(.getStarted)
    #expect(await pumpUntil(3) { co.flow.startEnabled })
    co.actions.startTalos()
    co.actions.back()
    #expect(co.flow.step == .readiness && co.flow.start == .starting)
    c.startHeld = false
    #expect(await pumpUntil(3) { co.flow.step == .phone })
    #expect(c.agentStarts == 1)
  }

  @Test func noLooksWhileOurOwnInstallRuns() async throws {
    let (co, _, c, h) = base.make(provisions: [.ok], signedIn: true, autoStart: false)
    defer { try? FileManager.default.removeItem(atPath: h) }
    c.facts = .fake(found: false)
    c.installHeld = true
    co.send(.getStarted)
    #expect(await pumpUntil(3) { co.flow.claude == .install })
    co.actions.installClaude()
    await pump(0.1)
    let reads = c.factReads
    await pump(0.5)
    #expect(c.factReads == reads)
    c.installHeld = false
    c.facts = .fake()
    #expect(await pumpUntil(3) { co.flow.claude == .ready })
  }

  // MARK: install

  @Test func installRunsOnceShowsInstallingThroughoutAndThenLooksAgain() async throws {
    let (co, _, c, h) = base.make(provisions: [.ok], signedIn: true, autoStart: false)
    defer { try? FileManager.default.removeItem(atPath: h) }
    c.facts = .fake(found: false)
    c.installHeld = true
    co.send(.getStarted)
    #expect(await pumpUntil(3) { co.flow.claude == .install })
    co.actions.installClaude()
    co.actions.installClaude()
    #expect(co.flow.claude == .installing)
    await pump(0.3)
    #expect(c.installs == 1)
    #expect(co.flow.claude == .installing, "the status file has no phase yet: the row does not flicker back to Install")
    c.facts = .fake()
    c.installHeld = false
    #expect(await pumpUntil(3) { co.flow.claude == .ready })
    #expect(!co.extras.installFailed)
  }

  @Test func aFailedInstallSaysSoAndOffersInstallAgain() async throws {
    let (co, _, c, h) = base.make(provisions: [.ok], signedIn: true, autoStart: false)
    defer { try? FileManager.default.removeItem(atPath: h) }
    c.facts = .fake(found: false)
    c.installOk = false
    co.send(.getStarted)
    #expect(await pumpUntil(3) { co.flow.claude == .install })
    co.actions.installClaude()
    #expect(await pumpUntil(3) { co.extras.installFailed })
    #expect(await pumpUntil(3) { co.flow.claude == .install })
    c.installOk = true
    co.actions.installClaude()
    #expect(!co.extras.installFailed, "a new try clears the old failure")
  }
}

/// The live wiring of the runtime seam: the same rule the supervisor reads, never a guess.
@Suite("Onboarding runtime seam")
@MainActor
struct OnboardingRuntimeSeamTests {
  private func json(_ s: String) -> Data { Data(s.utf8) }

  @Test func sdkOnlyWhenTheConfigSaysSo() {
    #expect(OnboardingLive.isSdkRuntime(desktop: json(#"{"main":{"runtime":"sdk"}}"#), bridgeConfig: nil))
    #expect(!OnboardingLive.isSdkRuntime(desktop: json(#"{"main":{"runtime":"cli"}}"#), bridgeConfig: nil))
    #expect(!OnboardingLive.isSdkRuntime(desktop: nil, bridgeConfig: nil), "no file: the terminal path")
    #expect(!OnboardingLive.isSdkRuntime(desktop: json(#"{"main":{"runtime":"bogus"}}"#), bridgeConfig: nil), "invalid is not sdk")
  }

  @Test func theSdkDefaultCounts() {
    #expect(OnboardingLive.isSdkRuntime(desktop: json(#"{"sdk_default":true}"#), bridgeConfig: nil))
  }

  @Test func aFleetLeadMainStaysOnTheTerminal() {
    let bridge = json(#"{"threads":[{"id":"main","session_opts":{"fleet_lead":true}}]}"#)
    #expect(!OnboardingLive.isSdkRuntime(desktop: json(#"{"main":{"runtime":"sdk"}}"#), bridgeConfig: bridge))
  }
}
