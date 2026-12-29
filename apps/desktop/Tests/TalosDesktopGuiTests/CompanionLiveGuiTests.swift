import AppKit
import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

import TalosTestSupport

@testable import TalosDesktop

let companionFixtures: String = {
  let here = URL(fileURLWithPath: #filePath)
  return here.appendingPathComponent("../../Fixtures/companion").standardized.path
}()

@MainActor
final class CompanionFixture {
  let suite = "talos.companion.test.\(UUID().uuidString)"
  let defaults: UserDefaults
  let controller: CompanionController
  var inputs = CompanionInputs()
  var mono: TimeInterval = 5000
  var wall = Date(timeIntervalSince1970: 1_793_462_400)
  var screens: [CompanionScreen]

  static var realVisible: CGRect { NSScreen.main?.visibleFrame ?? CGRect(x: 0, y: 40, width: 1440, height: 840) }

  /// The art folder variable as it was before this fixture changed it; `done()` puts it back.
  private let savedArtDir = SavedEnv("TALOS_COMPANION_DIR")

  init(enabled: Bool) {
    setenv("TALOS_COMPANION_DIR", companionFixtures, 1)
    defaults = UserDefaults(suiteName: suite)!
    if enabled { defaults.set(true, forKey: CompanionController.Key.enabled) }
    controller = CompanionController(defaults: defaults)
    // The middle of every range: the day's Rounds slots land in the middle of their ranges, never in the seconds a test lets pass
    // after the pinned 09:00 clock, and an idle antic never comes sooner than it could (23.5 s, and a wander 120 s, and later while the Mac is left alone). A test that wants Rounds starts them.
    controller.modelRandom = { ($0.lowerBound + $0.upperBound) / 2 }
    let v = Self.realVisible
    screens = [CompanionScreen(uuid: "TEST-A", frame: v, visibleFrame: v, isPrimary: true)]
    inputs.quiet = false
    inputs.session = .running(busy: false)
    controller.nowProvider = { [unowned self] in (self.mono, self.wall) }
    controller.pointerProvider = { CGPoint(x: -5000, y: -5000) }
    controller.visibilityOverride = true
    controller.start(
      inputs: { [unowned self] in self.inputs },
      host: CompanionController.Host(
        openTalos: {}, openSettings: {}, showCompose: { _ in }, composeIsVisible: { false },
        screens: { [unowned self] in self.screens }))
  }

  func done() {
    controller.shutdown()
    defaults.removePersistentDomain(forName: suite)
    savedArtDir.restore()
  }

  func advance(_ s: TimeInterval) {
    mono += s
    wall += s
    controller.inputsChanged()
  }
}

func feedFrame(
  busy: Bool = false, needs: Int = 0, unread: Int = 0, failed: Int = 0, rows: [[String: Any]] = [], reply: (String, Int)? = nil
) -> CompanionFeed {
  let o: [String: Any] = [
    "type": "companion_state", "link": "online", "mac_online": true, "busy": busy, "needs": needs, "working": 0, "queued": 0,
    "on_call": 0, "unread": unread, "failed": failed, "rows": rows,
    "last_reply": reply.map { ["thread_id": $0.0, "seq": $0.1] as [String: Any] } ?? NSNull(),
  ]
  guard case .companionState(let f)? = WebToNative.decode(o) else { fatalError("the test frame must decode") }
  return f
}

@MainActor
final class LiveFixture {
  let fx: CompanionFixture
  var paths: [String] = []
  var replyDone: [@MainActor (LastReplyTracker.Outcome) -> Void] = []
  var fallbackBanners: [String] = []
  var c: CompanionController { fx.controller }

  init(enabled: Bool = true) {
    _ = NSApplication.shared
    fx = CompanionFixture(enabled: enabled)
    c.host.openPath = { [unowned self] in self.paths.append($0) }
    c.host.requestReply = { [unowned self] thread, done in
      self.replyDone.append(done)
    }
    c.host.postReplyBanner = { [unowned self] id, name in self.fallbackBanners.append("\(id):\(name)") }
    fx.inputs.threads = [
      CompanionThreadRef(id: "general", name: "Daily plan"), CompanionThreadRef(id: "a1", name: "A thread"),
      CompanionThreadRef(id: "a2", name: "A thread"),
    ]
    fx.inputs.pageStatus = .ready
    feed(feedFrame())
  }

  func feed(_ f: CompanionFeed?) {
    fx.inputs.feed = f
    fx.inputs.pageStatus = f == nil ? .down : .ready
    fx.advance(0.5)
  }

  func done() { fx.done() }
}

@MainActor
@Suite("Companion LIVE panels", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
struct CompanionLiveGuiTests {
  @Test func theTrayAndTheReplyCardStayOutOfCapturesAndSharesWhenOpened() throws {
    let t = LiveFixture()
    defer { t.done() }
    t.feed(feedFrame(unread: 1, reply: ("general", 2)))
    t.c.showTray()
    let tray = try #require(t.c.trayPanelForTest)
    #expect(t.c.trayIsShowing && tray.sharingType == .none, "the tray lists thread names")
    t.c.openReplyCard(thread: "general")
    let card = try #require(t.c.cardPanelForTest)
    #expect(t.c.cardIsShowing && card.sharingType == .none, "the reply card shows reply text")
  }

  @Test func aTrayRowOpensItsThreadByIdEvenWithEqualNames() throws {
    let t = LiveFixture()
    defer { t.done() }
    t.feed(feedFrame(rows: [["thread_id": "a1", "state": "working"], ["thread_id": "a2", "state": "ready"]]))
    t.c.showTray()
    #expect(t.c.trayIsShowing)
    let v = try #require(t.c.trayViewForTest)
    try #require(v.rowViews.indices.contains(1))
    v.rowViews[1].onClick?(v.rowViews[1].row)
    #expect(t.paths == ["/t/a2"], "the id acts, not the name")
    #expect(!t.c.trayIsShowing)
  }

  @Test func signOutOrAStaleFeedClosesTheCard() {
    let t = LiveFixture()
    defer { t.done() }
    t.feed(feedFrame())
    t.c.openReplyCard(thread: "general")
    #expect(t.c.cardIsShowing)
    t.feed(nil)
    #expect(!t.c.cardIsShowing)
    #expect(t.c.cardViewForTest?.textField.stringValue == "")
  }
}
