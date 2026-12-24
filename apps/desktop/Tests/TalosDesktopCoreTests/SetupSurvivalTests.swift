import Foundation
import Testing

@testable import TalosDesktopCore

/// Setup outliving an update's restart: the updater waits while the window is in use, the restart comes back to the same step with the
/// pasted link, and the big window stays out of the way. Temporary home folders and a fake clock only.
@Suite("Setup survives an update")
struct SetupSurvivalTests {
  private let t0 = Date(timeIntervalSince1970: 1_800_000_000)
  private let link = "https://relay.example/join#code=abc123"

  private func home() throws -> String {
    let h = NSTemporaryDirectory() + "talos-setup-" + UUID().uuidString
    try FileManager.default.createDirectory(atPath: h, withIntermediateDirectories: true)
    return h
  }

  @Test func theUpdaterWaitsOnlyForAnUnfinishedSetupSomebodyIsIn() {
    let a = SetupActivity()
    #expect(!a.holdsUpdate(unfinished: true, now: t0))  // never opened
    a.opened(at: t0)
    #expect(a.holdsUpdate(unfinished: true, now: t0 + 29 * 60))
    #expect(!a.holdsUpdate(unfinished: false, now: t0))  // finished
    #expect(!a.holdsUpdate(unfinished: true, now: t0 + 30 * 60))  // left alone
    a.touched(at: t0 + 30 * 60)
    #expect(a.holdsUpdate(unfinished: true, now: t0 + 45 * 60))
    a.setWorking(true, at: t0 + 45 * 60)
    #expect(a.holdsUpdate(unfinished: true, now: t0 + 3 * 3600))  // a download still running
    a.setWorking(false, at: t0 + 3 * 3600)
    #expect(a.holdsUpdate(unfinished: true, now: t0 + 3 * 3600 + 60))
    a.closed()
    #expect(!a.holdsUpdate(unfinished: true, now: t0 + 3 * 3600 + 60))
  }

  @Test func theKeptPlaceHoldsTheLinkPrivatelyAndOnlyAsLongAsItShould() throws {
    let h = try home()
    defer { try? FileManager.default.removeItem(atPath: h) }
    let path = SetupResume.path(home: h)
    let place = SetupResume(step: .join, inviteChoice: true, joined: false, invite: link)
    place.save(home: h, now: t0)
    #expect(!FileManager.default.fileExists(atPath: path), "no setup is in progress")

    OnboardingMarker.set(home: h)
    place.save(home: h, now: t0)
    let mode = try FileManager.default.attributesOfItem(atPath: path)[.posixPermissions] as? Int
    #expect(mode == 0o600)
    place.save(home: h, now: t0 + 23 * 3600)  // saved again: the link's age is not restarted
    #expect(SetupResume.load(home: h, now: t0 + 23 * 3600)?.invite == link)
    let old = SetupResume.load(home: h, now: t0 + 24 * 3600)
    #expect(old?.step == .join && old?.invite == nil)
    #expect(try !String(contentsOfFile: path, encoding: .utf8).contains("abc123"))

    // the app stays open over the end of the link's life, with the link still in its box: saving drops it too, and does not start a new life
    SetupResume.clear(home: h)
    place.save(home: h, now: t0)
    for hours in [24.0, 25, 60] {
      place.save(home: h, now: t0 + hours * 3600)
      #expect(try !String(contentsOfFile: path, encoding: .utf8).contains("abc123"), "\(hours) h")
    }
    SetupResume(step: .join, inviteChoice: true, joined: false).save(home: h, now: t0 + 61 * 3600)  // the box was emptied
    place.save(home: h, now: t0 + 62 * 3600)  // pasted again
    #expect(SetupResume.load(home: h, now: t0 + 62 * 3600)?.invite == link)

    for gone in [OnboardingDismissal.set(home:), OnboardingMarker.clear(home:)] {  // closed on purpose; finished
      OnboardingMarker.set(home: h)
      OnboardingDismissal.clear(home: h)
      place.save(home: h, now: t0)
      gone(h)
      #expect(!FileManager.default.fileExists(atPath: path))
    }
  }

  @Test func aRestartedSetupComesBackToTheStepThatIsStillTrue() {
    typealias Step = OnboardingFlow.Step
    typealias Effect = OnboardingFlow.Effect
    let rows: [(Step, Bool, Bool, Bool, Step, [Effect])] = [
      // saved, invite question open, joined, folder there -> step, what runs
      (.ready, true, false, false, .ready, [.startDownload]),
      (.join, true, false, true, .join, []),  // the invite screen; nothing presses Join
      (.join, true, false, false, .ready, [.startDownload]),  // the folder is gone
      (.join, true, true, true, .readiness, [.checkReadiness]),  // joined, Continue not pressed yet
      (.join, false, true, true, .readiness, [.checkReadiness, .restartAgent, .startAgent]),
      (.readiness, false, false, true, .readiness, [.checkReadiness]),
      (.pair, false, false, true, .readiness, [.checkReadiness, .startAgent]),  // a code is one use: start, then the phone step
    ]
    for (step, choice, joined, configured, want, effects) in rows {
      let saved = SetupResume(step: step, inviteChoice: choice, joined: joined)
      let (flow, got) = OnboardingFlow.resumed(saved, configured: configured, choseLocalSetup: false)
      #expect(flow.step == want, "\(saved) configured \(configured)")
      #expect(got == effects, "\(saved) configured \(configured)")
    }
  }

  @Test func theBigWindowStaysAwayUntilSetupIsFinishedOrClosedOnPurpose() throws {
    let h = try home()
    defer { try? FileManager.default.removeItem(atPath: h) }
    OnboardingMarker.set(home: h)
    var gate = LaunchWindowGate()
    let held = gate.shouldOpen(enabled: true, setupHolds: OnboardingLaunch.holdsMainWindow(home: h, configured: true))
    #expect(!held)
    // the same after a Join; Connect this Mac (setup's step or the owner's press) is let through, the page there waits for a press
    #expect(OnboardingLaunch.holdsMainWindow(home: h, configured: true, door: .unasked))
    #expect(!OnboardingLaunch.holdsMainWindow(home: h, configured: true, door: .connectThisMac))
    // an update's quit takes the window with it: that is not the owner closing setup
    #expect(!OnboardingLaunch.isDeliberateClose(finished: false, needed: true, appQuitting: true))
    #expect(OnboardingLaunch.isDeliberateClose(finished: false, needed: true, appQuitting: false))
    OnboardingDismissal.set(home: h)
    #expect(!OnboardingLaunch.holdsMainWindow(home: h, configured: true))
    OnboardingDismissal.clear(home: h)
    OnboardingMarker.clear(home: h)
    #expect(!OnboardingLaunch.holdsMainWindow(home: h, configured: true))
  }
}
