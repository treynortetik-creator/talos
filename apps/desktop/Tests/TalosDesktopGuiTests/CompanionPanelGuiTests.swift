import AppKit
import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

@testable import TalosDesktop
import TalosTestSupport

// Real NSPanels, real CALayers, real CoreAudio listeners. Runs only with TALOS_GUI_TESTS=1 from a logged-in session (a green
// `local-ci` skips these: DESKTOP-COMPANION-SPEC section 10). Panels are shown for a moment and no test activates the app.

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
  var opened = 0
  var settingsOpened = 0
  var composeAnchors: [NSRect?] = []
  var composeVisible = false
  var pointer = CGPoint(x: -5000, y: -5000)
  var screens: [CompanionScreen]

  static var realVisible: CGRect { NSScreen.main?.visibleFrame ?? CGRect(x: 0, y: 40, width: 1440, height: 840) }

  /// The art folder variable as it was before this fixture changed it; `done()` puts it back.
  private let savedArtDir = SavedEnv("TALOS_COMPANION_DIR")

  init(art: String? = companionFixtures, enabled: Bool = false, mini: Bool = false, start: Bool = true) {
    if let art { setenv("TALOS_COMPANION_DIR", art, 1) } else { unsetenv("TALOS_COMPANION_DIR") }
    defaults = UserDefaults(suiteName: suite)!
    if enabled { defaults.set(true, forKey: CompanionController.Key.enabled) }
    if mini { defaults.set("mini", forKey: CompanionController.Key.size) }
    controller = CompanionController(defaults: defaults)
    // The middle of every range: the day's Rounds slots land in the middle of their ranges, never in the seconds a test lets pass
    // after the pinned 09:00 clock, and an idle antic never comes sooner than it could (23.5 s, and a wander 120 s, and later while the Mac is left alone). A test that wants Rounds starts them.
    controller.modelRandom = { ($0.lowerBound + $0.upperBound) / 2 }
    let v = Self.realVisible
    screens = [CompanionScreen(uuid: "TEST-A", frame: v, visibleFrame: v, isPrimary: true)]
    inputs.quiet = false
    inputs.session = .running(busy: false)
    controller.nowProvider = { [unowned self] in (self.mono, self.wall) }
    controller.pointerProvider = { [unowned self] in self.pointer }
    controller.visibilityOverride = true
    if start { startController() }
  }

  func startController() {
    controller.start(
      inputs: { [unowned self] in self.inputs },
      host: CompanionController.Host(
        openTalos: { [unowned self] in self.opened += 1 },
        openSettings: { [unowned self] in self.settingsOpened += 1 },
        showCompose: { [unowned self] in self.composeAnchors.append($0) },
        composeIsVisible: { [unowned self] in self.composeVisible },
        screens: { [unowned self] in self.screens }))
  }

  func done() {
    controller.shutdown()
    defaults.removePersistentDomain(forName: suite)
    savedArtDir.restore()
  }

  func spin(_ s: TimeInterval) { RunLoop.main.run(until: Date().addingTimeInterval(s)) }

  func advance(_ s: TimeInterval) {
    mono += s
    wall += s
    controller.inputsChanged()
  }

  func turnOn() {
    defaults.set(true, forKey: CompanionController.Key.enabled)
    controller.reconcile(hello: true)
  }
  func turnOff() {
    defaults.set(false, forKey: CompanionController.Key.enabled)
    controller.reconcile(hello: false)
  }

  /// The centre pixel of the sprite layer alone (not the ember overlay), as 0-255 channels.
  func spritePixel() -> (r: Int, g: Int, b: Int)? {
    guard let layer = controller.spriteViewForTest?.spriteLayerForTest else { return nil }
    let w = 96, h = 104
    let cs = CGColorSpace(name: CGColorSpace.sRGB)!
    guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: cs,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    else { return nil }
    layer.frame = CGRect(x: 0, y: 0, width: w, height: h)
    layer.render(in: ctx)
    guard let d = ctx.data else { return nil }
    let p = d.assumingMemoryBound(to: UInt8.self)
    let i = ((h / 2) * w + w / 2) * 4
    return (Int(p[i]), Int(p[i + 1]), Int(p[i + 2]))
  }
}

func near(_ a: (r: Int, g: Int, b: Int)?, _ r: Int, _ g: Int, _ b: Int, tol: Int = 8) -> Bool {
  guard let a else { return false }
  return abs(a.r - r) <= tol && abs(a.g - g) <= tol && abs(a.b - b) <= tol
}
/// The fixture cell colour: R 20+28*col, G 20+24*row, B 200.
func cell(_ col: Int, _ row: Int) -> (Int, Int, Int) { (20 + 28 * col, 20 + 24 * row, 200) }

@MainActor
@Suite("Companion panels", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
struct CompanionPanelGuiTests {
  // MARK: off by default

  @Test func offByDefaultOnACleanDefaultsNoPanelNoAtlasNoTimersNoListeners() {
    _ = NSApplication.shared
    let fx = CompanionFixture()
    defer { fx.done() }
    #expect(fx.controller.panels.isEmpty)
    #expect(!fx.controller.atlasIsLoaded)
    #expect(fx.controller.activeTimerCount == 0)
    #expect(fx.controller.activeListenerCount == 0)
    #expect(!fx.controller.isEnabled)
    fx.spin(0.3)
    #expect(fx.controller.panels.isEmpty, "still nothing a moment later")
    #expect(!NSApp.windows.contains { ($0 as? CompanionPanel)?.isVisible == true })
  }

  @Test func onThenRelaunchStillOn() {
    _ = NSApplication.shared
    let fx = CompanionFixture()
    defer { fx.done() }
    fx.turnOn()
    #expect(fx.controller.isOnScreen)
    fx.controller.shutdown()  // the app quits
    #expect(fx.controller.panels.isEmpty)
    let again = CompanionController(defaults: fx.defaults)
    again.nowProvider = fx.controller.nowProvider
    again.start(inputs: { fx.inputs }, host: CompanionController.Host(screens: { fx.screens }))
    defer { again.shutdown() }
    #expect(again.isOnScreen, "On, relaunch, still on")
  }

  // MARK: the panel recipe

  @Test func everyPanelIsBorderlessNonActivatingNeverKeyAndOnEverySpace() throws {
    _ = NSApplication.shared
    let fx = CompanionFixture()
    defer { fx.done() }
    let before = NSWorkspace.shared.frontmostApplication?.processIdentifier
    fx.turnOn()
    fx.controller.hoverForTest(true)
    fx.spin(0.3)
    #expect(fx.controller.controlsAreShowing)
    #expect(NSWorkspace.shared.frontmostApplication?.processIdentifier == before, "showing him never changes the frontmost app")
    #expect(fx.controller.panels.count == 3)
    for p in fx.controller.panels {
      #expect(p.styleMask.contains(.nonactivatingPanel))
      #expect(p.styleMask.contains(.borderless))
      #expect(!p.canBecomeKey && !p.canBecomeMain)
      #expect(!p.isKeyWindow && !p.isMainWindow)
      #expect(p.isFloatingPanel && p.level == .floating)
      #expect(!p.hidesOnDeactivate)
      #expect(!p.isOpaque && !p.hasShadow && p.backgroundColor == .clear)
      #expect(p.collectionBehavior.isSuperset(of: [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]))
      #expect(!p.isMovable)
      #expect(!p.canHide, "option-cmd-H must not take him")
      #expect(!p.isReleasedWhenClosed)
      #expect(p.animationBehavior == .none)
      if p === fx.controller.spritePanelForTest {
        #expect(p.sharingType == .readOnly, "the character's own panel shows in screenshots and screen shares (owner's yes 2026-11-01, spec 3.1)")
      } else {
        #expect(p.sharingType == .none, "the bubble and the controls can carry thread names and stay out of captures and shares (spec 3.1)")
      }
    }
    let sprite = try #require(fx.controller.spritePanelForTest)
    #expect(sprite.frame.size == CGSize(width: 96, height: 104))
    #expect(sprite.ignoresMouseEvents == false, "ignoresMouseEvents is never touched")
  }

  // MARK: on and off

  // MARK: the character

  // MARK: missing and corrupt art

  // MARK: hover, click, drag

  @Test func hoverShowsControlsAfterAMomentAndTheyStayUntilThePointerIsReallyGone() throws {
    _ = NSApplication.shared
    let fx = CompanionFixture(enabled: true)
    defer { fx.done() }
    fx.controller.hoverForTest(true)
    #expect(!fx.controller.controlsAreShowing, "not before 150 ms")
    fx.spin(0.3)
    #expect(fx.controller.controlsAreShowing)
    let cv = try #require(fx.controller.controlsViewForTest)
    #expect(cv.wordLabel.stringValue == "Ready")
    #expect(cv.composeButton.accessibilityLabel() != nil && cv.openButton.accessibilityLabel() != nil)
    #expect(cv.composeButton.frame.width >= 44 && cv.composeButton.frame.height >= 44)
    // Pointer still over him when the 400 ms runs out: lost exit events must not hide it.
    let sprite = try #require(fx.controller.spritePanelForTest).frame
    fx.pointer = CGPoint(x: sprite.midX, y: sprite.midY)
    fx.controller.hoverForTest(false)
    fx.spin(0.6)
    #expect(fx.controller.controlsAreShowing, "the pointer is still there")
    fx.pointer = CGPoint(x: -5000, y: -5000)
    fx.controller.hoverForTest(false)
    fx.spin(0.2)
    #expect(fx.controller.controlsAreShowing, "stays 400 ms so crossing the gap works")
    fx.spin(0.4)
    #expect(!fx.controller.controlsAreShowing)
  }

  @Test func dragStaysFullyOnScreenSavesTheSpotAndClosesWhatFollows() throws {
    _ = NSApplication.shared
    let fx = CompanionFixture(enabled: true)
    defer { fx.done() }
    let v = fx.screens[0].visibleFrame
    fx.controller.hoverForTest(true)
    fx.spin(0.3)
    fx.inputs.session = .stopped(byOwner: false)
    fx.advance(1)
    #expect(fx.controller.controlsAreShowing && fx.controller.bubbleIsShowing)
    fx.controller.dragBeganForTest(right: false)
    #expect(!fx.controller.controlsAreShowing && !fx.controller.bubbleIsShowing, "nothing follows a moving sprite")
    #expect(fx.controller.lastOutput?.dragging == true)
    fx.pointer = CGPoint(x: v.minX - 400, y: v.maxY + 400)
    fx.controller.dragMovedForTest(to: CGPoint(x: v.minX - 400, y: v.maxY + 400), right: false)
    let p = try #require(fx.controller.spritePanelForTest)
    #expect(v.contains(p.frame), "the figure stays fully on screen: \(p.frame) in \(v)")
    fx.pointer = CGPoint(x: v.midX, y: v.midY)
    fx.controller.dragMovedForTest(to: CGPoint(x: v.midX, y: v.midY), right: true)
    fx.controller.dragEndedForTest()
    let saved = fx.defaults.array(forKey: CompanionController.Key.posPrefix + "TEST-A") as? [Double]
    #expect(saved?.count == 2)
    #expect(fx.defaults.string(forKey: CompanionController.Key.display) == "TEST-A")
    #expect(fx.controller.lastOutput?.dragging == false)
    #expect(fx.controller.bubbleIsShowing, "the held bubble shows at the drop")
    // The saved spot comes back after off and on.
    let before = p.frame.origin
    fx.turnOff()
    fx.turnOn()
    let after = try #require(fx.controller.spritePanelForTest).frame.origin
    #expect(abs(after.x - before.x) < 1 && abs(after.y - before.y) < 1)
  }

  // MARK: right-click, Hide, Snooze, Size

  @Test func rightClickHideSnoozeSizeAndSettingsAllDoWhatTheyAreCalled() throws {
    _ = NSApplication.shared
    let fx = CompanionFixture(enabled: true)
    defer { fx.done() }
    let menu = fx.controller.menuForTest()
    #expect(menu.items.map(\.title) == ["Hide", "Snooze for 1 hour", "Size", "", "Settings…"])
    let sizeMenu = try #require(menu.items[2].submenu)
    #expect(sizeMenu.items.map(\.title) == ["Standard", "Mini"])
    #expect(sizeMenu.items[0].state == .on && sizeMenu.items[1].state == .off)
    func fire(_ item: NSMenuItem) { _ = item.target?.perform(item.action!, with: item) }
    fire(sizeMenu.items[1])
    fx.controller.reconcile(hello: false)
    #expect(try #require(fx.controller.spritePanelForTest).frame.size == CGSize(width: 44, height: 44))
    #expect(fx.controller.menuForTest().items[2].submenu?.items[1].state == .on)
    fire(menu.items[4])
    #expect(fx.settingsOpened == 1)
    fire(menu.items[1])
    #expect(fx.controller.panels.isEmpty && fx.controller.snoozedUntil != nil)
    fx.controller.endSnooze()
    #expect(fx.controller.isOnScreen)
    fire(fx.controller.menuForTest().items[0])
    fx.controller.reconcile(hello: false)
    #expect(fx.controller.panels.isEmpty)
    #expect(!fx.defaults.bool(forKey: CompanionController.Key.enabled), "Hide sets enabled to false: the same state as the Settings toggle")
  }

  // MARK: rounds

  // MARK: system

}
