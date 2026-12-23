import Foundation
import Testing

@testable import TalosDesktopCore

/// Apple's installer helper "appears" after a number of looks, as the real one takes a moment after `xcode-select --install`. It only
/// comes to the front when `comesFront` says so (what the system's frontmost app answers), whatever `activate` answered. Every call is
/// written to `log`, in order.
private final class AppearingApps: AppActivating, @unchecked Sendable {
  private let lock = NSLock()
  private var looks = 0
  private var acts = 0
  private var _log: [String] = []
  private var _front: String? = "com.example.talos"
  let appearsAtLook: Int?
  let id: String
  /// The look (1-based) from which the helper is frontmost; nil: never.
  let comesFront: Int?
  init(appearsAtLook: Int?, id: String = AppleInstallerFront.bundleID, comesFront: Int? = nil) {
    self.appearsAtLook = appearsAtLook
    self.id = id
    self.comesFront = comesFront
  }
  var count: Int { lock.withLock { acts } }
  var log: [String] { lock.withLock { _log } }
  /// One look per attempt (the bring-forward asks once each time round).
  func isRunning(bundleID: String) -> Bool {
    lock.withLock {
      guard bundleID == id else { return false }
      looks += 1
      return appearsAtLook.map { looks >= $0 } ?? false
    }
  }
  func yieldActivation(toBundleID: String) { lock.withLock { _log.append("yield:" + toBundleID) } }
  func activate(bundleID: String) -> Bool {
    lock.withLock {
      acts += 1
      _log.append("activate:" + bundleID)
      if let c = comesFront, acts >= c { _front = id }
      return bundleID == id
    }
  }
  var frontmostBundleId: String? { lock.withLock { _front } }
}

@Suite("Apple's installer comes forward")
struct AppleInstallerFrontTests {
  @Test func itLooksAgainUntilTheHelperAppearsThenRaisesIt() async {
    let apps = AppearingApps(appearsAtLook: 4, comesFront: 1)
    let slept = Counter()
    let ok = await AppleInstallerFront.bringForward(apps, attempts: 10, interval: 0.5, sleep: { _ in slept.bump() })
    #expect(ok)
    #expect(apps.count == 1, "nothing is raised before the helper runs, and it stops at the first success")
    #expect(slept.value == 4, "one pause per look")
  }

  @Test func aHelperThatNeverAppearsGivesUpAfterTheAttemptsAndSaysSo() async {
    let apps = AppearingApps(appearsAtLook: nil)
    let ok = await AppleInstallerFront.bringForward(apps, attempts: 5, interval: 0.5, sleep: { _ in })
    #expect(!ok)
    #expect(apps.log.isEmpty, "nothing is asked of an app that is not running")
  }

}

private final class Counter: @unchecked Sendable {
  private let lock = NSLock()
  private var n = 0
  func bump() { lock.withLock { n += 1 } }
  var value: Int { lock.withLock { n } }
}

@Suite("Where the app runs from")
struct AppLocationTests {
  let id = "8A0F1C52-6D2B-4F0E-9B1E-3F5A7C9D2E10"

  @Test func aTranslocatedCopyIsOffered() {
    let p = "/private/var/folders/xy/abc123/T/AppTranslocation/\(id)/d/Talos.app"
    #expect(AutoUpdate.isTranslocated(p))
    #expect(AppLocation.shouldOfferMove(bundlePath: p, home: "/home/alex", isRelease: true))
  }

  @Test func onlyTheOwnersApplicationsFolderIsARightPlaceAndSystemApplicationsNeedsAMove() {
    for p in ["/home/alex/Applications/Talos.app", "/home/alex/Applications/Utilities/Talos.app"] {
      #expect(!AppLocation.shouldOfferMove(bundlePath: p, home: "/home/alex", isRelease: true), Comment(rawValue: p))
    }
    #expect(AppLocation.moveReason(bundlePath: "/Applications/Talos.app", home: "/home/alex", isRelease: true) == .systemApplications, "the updater refuses /Applications")
    #expect(AppLocation.moveReason(bundlePath: "/Applications/Utilities/Talos.app", home: "/home/alex", isRelease: true) == .systemApplications)
    #expect(AppLocation.moveReason(bundlePath: "/home/alex/Downloads/Talos.app", home: "/home/alex", isRelease: true) == .elsewhere)
    #expect(AppLocation.shouldOfferMove(bundlePath: "/home/alex/ApplicationsOld/Talos.app", home: "/home/alex", isRelease: true), "a folder that only starts with the same word")
    #expect(AppLocation.shouldOfferMove(bundlePath: "/home/node/Applications/Talos.app", home: "/home/alex", isRelease: true), "another person's Applications folder is not mine")
  }

}
