import CoreGraphics
import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("Screen: a locked Mac and the system security apps")
struct ScreenLockedTests {
  static func system(_ id: String, name: String) -> [String: Any] {
    ["bundle_id": id, "team_id": NSNull(), "requirement": "anchor apple and identifier \"\(id)\"", "name": name, "signer": "apple"]
  }

  // MARK: the deny list

  @Test(arguments: ["com.apple.loginwindow", "com.apple.SecurityAgent"])
  func theAllowStoreRefusesAnOwnerTapForASystemApp(id: String) {
    let app = Self.system(id, name: "System")
    let h = TempHome()
    defer { h.cleanup() }
    let s = h.store()
    #expect(s.add(ProofKit.proof(app: app)) == .failure(.proof(.denied)))
    #expect(s.allowedApps().isEmpty)
    #expect(!FileManager.default.fileExists(atPath: h.listPath), "nothing written")
  }

  // MARK: the lock

  nonisolated(unsafe) static let realLocked: [String: Any] = [
    "kCGSSessionUserIDKey": 501, "CGSSessionScreenIsLocked": 1, "kCGSSessionLoginwindowSafeLogin": 0, "kCGSSessionGroupIDKey": 20,
    "kCGSessionLoginDoneKey": 1, "kCGSSessionOnConsoleKey": 1, "CGSSessionScreenLockedTime": 1_794_977_115, "kCGSSessionSystemSafeBoot": 0,
  ]

  @Test func theSessionDictionaryDecidesAndFailsClosed() {
    #expect(ScreenLockState.isLocked(session: Self.realLocked))
    var open = Self.realLocked
    open.removeValue(forKey: "CGSSessionScreenIsLocked")
    #expect(!ScreenLockState.isLocked(session: open), "the same session unlocked")
    #expect(ScreenLockState.isLocked(session: nil), "unreadable")
    var away = open
    away["kCGSSessionOnConsoleKey"] = 0
    #expect(ScreenLockState.isLocked(session: away), "another user has the console")
    var login = open
    login["kCGSessionLoginDoneKey"] = 0
    #expect(ScreenLockState.isLocked(session: login), "still logging in")
  }

  static let verbs: [String] = [
    #"{"op":"shot"}"#, #"{"op":"click","x":10,"y":10}"#, #"{"op":"type","text":"hi"}"#, #"{"op":"key","keys":"cmd+r"}"#,
    #"{"op":"scroll","x":10,"y":10,"dy":-3}"#, #"{"op":"open_app","bundle_id":"com.example.notes"}"#, #"{"op":"apps"}"#,
  ]

  enum Why: CaseIterable { case sessionLocked, loginwindowInFront, screenSaverInFront }

  @Test(arguments: Why.allCases)
  func everyVerbAnswersLockedAndDoesNothing(why: Why) async throws {
    let front: ScreenApp
    switch why {
    case .sessionLocked: front = Fx.notes
    case .loginwindowInFront: front = ScreenApp(bundleID: "com.apple.loginwindow", pid: 88, name: "loginwindow")
    case .screenSaverInFront: front = ScreenApp(bundleID: "com.apple.ScreenSaver.Engine", pid: 89, name: "ScreenSaverEngine")
    }
    let input = FakeInput()
    let capture = FakeCapture(Fx.content(), colours: Fx.colours)
    let apps = FakeApps(front: front)
    var core = Fx.core(capture: capture, input: input, apps: apps)
    core.isLocked = { why == .sessionLocked }
    // everything is allowed, even the system app in front: the answer must not depend on the list
    let list = FixedAllowList(apps: [front.bundleID!, "com.example.notes"].map { ScreenAllowedApp(bundleID: $0) })
    let signing = FakeSigning()
    signing.lookups[front.pid] = .signed(
      ScreenCodeIdentity(bundleID: front.bundleID!, teamID: nil, requirement: "r", name: front.name, signer: .apple))
    let p = ScreenProtocol(service: core, allowList: list, signing: signing)
    for line in Self.verbs {
      let o = try await answer(p, line)
      let e = errorOf(o)
      #expect(o["ok"] as? Bool == false, "\(line)")
      #expect(e.code == "screen_locked", "\(line)")
    }
    #expect(input.posted.isEmpty, "no input posted")
    #expect(capture.plans.isEmpty && capture.contentCalls == 0, "no screen read")
    #expect(apps.opened.isEmpty, "nothing opened")
  }

  @Test func aLockThatComesDownMidTypingStopsTheRest() throws {
    let input = FakeInput()
    var core = Fx.core(input: input)
    let count = Locked()
    input.after = { _ in count.lock() }
    core.isLocked = { count.isLocked }
    #expect(throws: ScreenRefusal.screenLocked) { try core.perform(.type(String(repeating: "a", count: 40)), allowedBundleIDs: ["com.example.notes"]) }
    #expect(input.posted.count == 1)
  }
}

private final class Locked: @unchecked Sendable {
  private let l = NSLock()
  private var v = false
  var isLocked: Bool { l.withLock { v } }
  func lock() { l.withLock { v = true } }
}
