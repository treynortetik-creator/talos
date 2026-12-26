import AppKit
import Foundation
import SwiftUI
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosDesktop
@testable import TalosSupervisor

// The Mac app's own windows for someone who has not finished setup. Runs only with TALOS_GUI_TESTS=1; nothing here activates the app
// on purpose, and the report sheet is closed by the test itself. Both suites use only what the app had before these repairs, so they
// compile on the older code too: the pictures show "before", and the checks fail there.

@MainActor private final class Shot { var data: Data? }

/// An offscreen window around one view, in the light look.
@MainActor
private enum Stage {
  static var keep: [NSWindow] = []

  static func host<V: View>(_ v: V, _ size: NSSize) -> NSHostingView<AnyView> {
    let h = NSHostingView(rootView: AnyView(v.frame(width: size.width, height: size.height)))
    let w = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.titled], backing: .buffered, defer: false)
    w.isReleasedWhenClosed = false
    w.animationBehavior = .none
    keep.append(w)
    w.appearance = NSAppearance(named: .aqua)
    w.contentView = h
    h.frame = NSRect(origin: .zero, size: size)
    return h
  }

  static func bitmap(_ v: NSView) async throws -> NSBitmapImageRep {
    await pump(1.2) // timing-ok: the views load on their own first; nothing says when they are done
    v.layoutSubtreeIfNeeded()
    v.displayIfNeeded()
    let rep = try #require(v.bitmapImageRepForCachingDisplay(in: v.bounds))
    v.cacheDisplay(in: v.bounds, to: rep)
    return rep
  }

  /// Into TALOS_SHOT_DIR, else a scratch folder.
  static func save(_ v: NSView, _ name: String) async throws {
    let dir = ProcessInfo.processInfo.environment["TALOS_SHOT_DIR"] ?? (TestTemp.base as NSString).appendingPathComponent("before-setup")
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let data = try #require(try await bitmap(v).representation(using: .png, properties: [:]))
    try data.write(to: URL(fileURLWithPath: dir + "/" + name + ".png"))
  }

  static let setupSize = NSSize(width: 760, height: 560)
  static let settingsSize = NSSize(width: 900, height: 700)

  /// The readiness screen with the Claude row as `facts` says; nil: still checking.
  static func readiness(_ facts: ReadyFacts?) -> NSHostingView<AnyView> {
    var flow = OnboardingFlow()
    flow.apply(.getStarted)
    flow.apply(.downloadDone)
    if let facts { flow.apply(.readinessFacts(facts)) }
    return host(OnboardingRootView(flow: flow), setupSize)
  }

  /// A controller on the scratch HOME, with no setup.
  static func model() throws -> SupervisorController {
    cannotTakeTheKeyboard()
    _ = TmuxWorld.root
    TmuxWorld.hookBundle()
    try #require(SupervisorController.configPath.hasPrefix(TmuxWorld.root), "refusing to build a controller on the real config")
    try? FileManager.default.removeItem(atPath: SupervisorController.configPath)
    return SupervisorController(store: MemoryStore(), socket: guiTestSocket)
  }
}

@MainActor
@Suite("Before setup: pictures", .serialized, .guiExclusive, .scratchWorld, .enabled(if: guiTestsEnabled))
struct BeforeSetupPicturesGuiTests {
  @Test func openTalos() async throws {
    _ = NSApplication.shared
    let m = try Stage.model()
    let web = WebController()
    web.configure(relayUrl: "", configEnv: ["TALOS_APP_HOME": TmuxWorld.root + "/no-chat"])
    defer { web.localChat?.close() }
    var opened: [String] = []
    AppMenuActions.perform(.showTalos, model: m, web: web, open: { opened.append($0) })
    if opened.contains("onboarding") {
      try await Stage.save(Stage.host(OnboardingRootView(flow: OnboardingFlow()), Stage.setupSize), "3-open-talos")
    } else {
      let window = try #require(web.localChat?.window)
      #expect(await pumpUntil(15) { window.contentView is NSStackView }) // timing-ok: ends as soon as the window shows its fallback
      try await Stage.save(try #require(window.contentView), "3-open-talos")
    }
  }

  @Test func privacy() async throws {
    _ = NSApplication.shared
    let m = try Stage.model()
    let saved = ScreenHelperHost.notServingReason
    ScreenHelperHost.notServingReason = "/home/alex/.config/talos/app/run is not a private folder of this user"
    defer { ScreenHelperHost.notServingReason = saved }
    SettingsNavigator.shared.selected = .permissions
    try await Stage.save(Stage.host(SettingsView(model: m), Stage.settingsSize), "5-6-privacy")
  }

  @Test func settings() async throws {
    _ = NSApplication.shared
    let m = try Stage.model()
    SettingsNavigator.shared.selected = .agent
    try await Stage.save(Stage.host(SettingsView(model: m), Stage.settingsSize), "7-settings-before-setup")
  }

  @Test func claudeRow() async throws {
    _ = NSApplication.shared
    try await Stage.save(Stage.readiness(nil), "8-claude-checking")
    try await Stage.save(Stage.readiness(.fake(signedIn: false)), "8-claude-sign-in")
  }

  @Test func gettingReadyAndQuickMessage() async throws {
    _ = NSApplication.shared
    _ = try Stage.model()
    var flow = OnboardingFlow()
    flow.apply(.getStarted)
    try await Stage.save(Stage.host(OnboardingRootView(flow: flow), Stage.setupSize), "4-getting-ready")
    let quick = QuickCompose.shared
    quick.resetForTest()
    quick.hasServerForTest = false
    defer {
      quick.resetForTest()
      quick.hasServerForTest = nil
    }
    try await Stage.save(try #require(quick.contentViewForTest()), "9-quick-message")
  }

  @Test func agentCard() async throws {
    _ = NSApplication.shared
    let m = try Stage.model()
    m.configured = true
    m.status.mainRuntime = .cli
    let helper = SuperviseAgentHost.shared
    helper.resolve = { _ in TalosAppCLI.Resolved(command: ["/usr/bin/true"], env: [:]) }
    helper.run = { _, _, _ in RunResult(status: 0, stdout: Data("state = running\n\tpid = 4".utf8), stderr: Data(), timedOut: false) }
    defer { helper.resetForTests() }
    helper.turnOn(config: m.configNow, home: TmuxWorld.root + "/helper-home")
    await helper.whenInstalled()
    SettingsNavigator.shared.selected = .agent
    try await Stage.save(Stage.host(SettingsView(model: m), Stage.settingsSize), "11-agent-card")
  }

  /// The sheet is a modal alert: a timer in its own run loop takes the picture and ends it, which presses nothing.
  @Test func reportABug() throws {
    _ = NSApplication.shared
    cannotTakeTheKeyboard()
    let dir = ProcessInfo.processInfo.environment["TALOS_SHOT_DIR"] ?? (TestTemp.base as NSString).appendingPathComponent("before-setup")
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let shot = Shot()
    let timer = Timer(timeInterval: 1.5, repeats: false) { _ in // timing-ok: the alert must be up before it is drawn; nothing says when
      MainActor.assumeIsolated {
        if let v = NSApp.modalWindow?.contentView, let rep = v.bitmapImageRepForCachingDisplay(in: v.bounds) {
          v.cacheDisplay(in: v.bounds, to: rep)
          shot.data = rep.representation(using: .png, properties: [:])
        }
        NSApp.abortModal()
      }
    }
    RunLoop.main.add(timer, forMode: .modalPanel)
    SetupReportSheet.present(talosWindow: false, openTalos: {})
    try #require(shot.data).write(to: URL(fileURLWithPath: dir + "/13-report-a-bug.png"))
  }
}

@MainActor
@Suite("Before setup: windows", .serialized, .guiExclusive, .scratchWorld, .enabled(if: guiTestsEnabled))
struct BeforeSetupGuiTests {
  @Test func talosHelpOpensTheSetupWindow() throws {
    _ = NSApplication.shared
    let m = try Stage.model()
    var opened: [String] = []
    AppMenuActions.perform(.help, model: m, web: WebController(), open: { opened.append($0) })
    #expect(opened == ["onboarding"])
  }

  /// "Checking" turning into a button moves nothing: the two pictures differ only inside the row's card, the card keeps its top and
  /// bottom, and the row's name stays on the same pixels.
  @Test(arguments: [false, true])
  func theClaudeRowKeepsItsPlace(notInstalled: Bool) async throws {
    _ = NSApplication.shared
    let before = try await Stage.bitmap(Stage.readiness(nil))
    let after = try await Stage.bitmap(Stage.readiness(notInstalled ? .fake(found: false) : .fake(signedIn: false)))
    let scale = before.pixelsWide / Int(Stage.setupSize.width)
    let card = try #require(cardRows(before, scale: scale))
    #expect(cardRows(after, scale: scale) == card, "the row's card moved or changed height")
    // the card starts 64 pt in; its padding, the mark's box and the gap put the name at 108 pt
    let name = (x: 108 * scale..<152 * scale, y: card.lowerBound + 12 * scale..<card.lowerBound + 30 * scale)
    var outside = 0
    var onName = 0
    for y in 0..<before.pixelsHigh {
      for x in 0..<before.pixelsWide where before.colorAt(x: x, y: y) != after.colorAt(x: x, y: y) {
        if !card.contains(y) { outside += 1 }
        if name.x.contains(x), name.y.contains(y) { onName += 1 }
      }
    }
    #expect(outside == 0, "pixels changed outside the row")
    #expect(onName == 0, "the row's name moved")
  }

  /// The pixel rows of the Claude card: the long run, below the step bar, that is not the screen's cream just inside the card's left edge.
  private func cardRows(_ rep: NSBitmapImageRep, scale: Int) -> Range<Int>? {
    var start: Int?
    for y in 100 * scale..<rep.pixelsHigh {
      let inCard = rep.colorAt(x: 68 * scale, y: y) != rep.colorAt(x: 10 * scale, y: y)
      if inCard, start == nil { start = y }
      if !inCard, let s = start {
        if y - s > 50 * scale { return s..<y }
        start = nil
      }
    }
    return nil
  }
}
