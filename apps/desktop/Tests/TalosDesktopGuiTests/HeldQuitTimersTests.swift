import AppKit
import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

@testable import TalosDesktop
@testable import TalosSupervisor

/// #1865: a quit that AppKit holds (`.terminateLater`) runs the main loop in the modal-panel mode, not the default one. A `Timer.scheduledTimer`
/// never fires there, so everything that has to move during the hold must be a `.common` timer. These tests spin the real main run loop in
/// that mode (no window, no GUI, nothing opened), so they run without TALOS_GUI_TESTS.
@MainActor
@Suite("Held quit: timers keep firing in the modal loop", .serialized)
struct HeldQuitTimersTests {
  /// AppKit adds its modal and tracking modes to the common set when the application starts; a test process has no NSApplication, so the same
  /// is done here (no AppKit, no window). Without it `.common` would mean the default mode alone and these tests would say nothing.
  static func joinCommonModes() {
    for m in [RunLoop.Mode.modalPanel, .eventTracking] { CFRunLoopAddCommonMode(CFRunLoopGetMain(), CFRunLoopMode(m.rawValue as CFString)) }
  }

  /// Spins the main loop the way AppKit does while a quit is held.
  private func spin(_ seconds: Double, mode: RunLoop.Mode = .modalPanel) {
    Self.joinCommonModes()
    let until = Date().addingTimeInterval(seconds)
    while Date() < until { RunLoop.main.run(mode: mode, before: min(until, Date().addingTimeInterval(0.05))) }
  }

  private final class Count: @unchecked Sendable {
    private let lock = NSLock()
    private var n = 0
    func bump() { lock.withLock { n += 1 } }
    var value: Int { lock.withLock { n } }
  }

  @Test func aCommonRepeatingTimerFiresInTheModalPanelLoop() {
    Self.joinCommonModes()
    let c = Count()
    let t = Timer.commonRepeating(every: 0.1) { _ in c.bump() }
    defer { t.invalidate() }
    spin(0.75)  // timing-ok: the period is 0.1 s; what is tested is that it fires in this mode at all
    #expect(c.value >= 3, "fired \(c.value) times in the modal-panel loop")
  }

  @Test func aCommonRepeatingTimerFiresWhileATrackingLoopRuns() {
    Self.joinCommonModes()
    let c = Count()
    let t = Timer.commonRepeating(every: 0.1) { _ in c.bump() }
    defer { t.invalidate() }
    spin(0.75, mode: .eventTracking)  // timing-ok: same as above, for a menu being tracked
    #expect(c.value >= 3, "fired \(c.value) times in the event-tracking loop")
  }

  /// The premise: a default-mode timer is deaf in that loop. If this ever fails, the modal-loop tests above prove nothing.
  @Test func aDefaultModeTimerDoesNotFireInTheModalPanelLoop() {
    let c = Count()
    let t = Timer(timeInterval: 0.1, repeats: true) { _ in c.bump() }
    RunLoop.main.add(t, forMode: .default)
    defer { t.invalidate() }
    spin(0.75)  // timing-ok: a negative check over several periods
    #expect(c.value == 0, "a default-mode timer fired \(c.value) times in the modal-panel loop")
  }

  /// A held quit end to end with hooks of the test's own: the host is "gone" after a moment, and the modal loop alone carries the quit to its reply.
  @Test func aHeldQuitEndsInTheModalPanelLoopOnceTheStopIsDone() {
    Self.joinCommonModes()
    let q = QuitCoordinator.shared
    q.resetForTests()
    defer { q.resetForTests() }
    var stopped = false
    var replies: [Bool] = []
    q.hooks = QuitCoordinator.Hooks(
      inputs: { QuitPlan.Inputs(hostKeepsAgent: false, sessionActive: true) },
      stop: {}, isStopped: { stopped }, reply: { replies.append($0) })
    #expect(q.shouldTerminate() == .terminateLater)
    spin(0.6)  // timing-ok: the stop is not done yet; the quit must still be held
    #expect(replies.isEmpty)
    stopped = true
    let began = Date()
    while replies.isEmpty, Date().timeIntervalSince(began) < 5 { spin(0.1) }  // timing-ok: the poll is 0.2 s; 5 s is the ceiling
    #expect(replies == [true], "the held quit never ended in the modal-panel loop")
  }

  /// The status copies a held quit and the menu read are fed by timers made in these files: none of them may go back to a default-mode timer.
  @Test func theStatusTimersAreNotDefaultModeTimers() throws {
    let dir = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("Sources/TalosDesktop")
    for name in ["SupervisorController.swift", "StatusCoordinator.swift", "QuitCoordinator.swift"] {
      let text = try String(contentsOf: dir.appendingPathComponent(name), encoding: .utf8)
      #expect(!text.contains("scheduledTimer"), "\(name) makes a default-mode timer; use Timer.commonRepeating (#1865)")
    }
    let sup = try String(contentsOf: dir.appendingPathComponent("SupervisorController.swift"), encoding: .utf8)
    #expect(sup.contains("refresh = Timer.commonRepeating(every: 1)"), "the 1 s status refresh must be a .common timer (#1865)")
    // No main-queue hop inside the refresh timer's closure or StatusCoordinator.schedule's: the text from the timer's start to the end of its
    // closure is scanned for the hop tokens (a hop never runs inside a nested modal loop, #1865).
    let status = try String(contentsOf: dir.appendingPathComponent("StatusCoordinator.swift"), encoding: .utf8)
    for (name, text, start) in [("SupervisorController", sup, "refresh = Timer.commonRepeating(every: 1)"), ("StatusCoordinator.schedule", status, "private func schedule(")] {
      let from = try #require(text.range(of: start), "\(name): the timer is not where the test looks for it")
      let rest = text[from.upperBound...]
      let body = rest.range(of: "\n  }\n").map { String(rest[..<$0.lowerBound]) } ?? String(rest.prefix(400))
      let closure = String(body.prefix(500))
      for token in ["Task {", "Task{", "MainActor.run", "DispatchQueue.main"] {
        #expect(!closure.contains(token), "\(name): the timer closure hops with `\(token)` (#1865)")
      }
    }
  }

  /// The stop the quit sends to the helper reports back while the main loop is spun inside a main-queue block (a test body is one, and so can
  /// be the call that ends in AppKit's held-quit loop). A main-actor hop never runs there, so `sdkStopOutstanding` stayed true and the quit held
  /// for its whole limit. Stubs only: no talos-app, no launchctl.
  @Test func theStopsReplyReachesTheHostInsideTheModalLoop() {
    Self.joinCommonModes()
    let h = SuperviseAgentHost.shared
    h.resolve = { _ in TalosAppCLI.Resolved(command: ["/home/alex/bin/talos-app"], env: [:]) }
    h.run = { _, _, _ in RunResult(status: 0, stdout: Data(), stderr: Data(), timedOut: false) }
    defer { h.resetForTests() }
    h.askToStopSdkMain(config: DesktopConfig.defaults, home: "/home/alex/talos")
    #expect(h.sdkStopOutstanding)
    let began = Date()
    while h.sdkStopOutstanding, Date().timeIntervalSince(began) < 5 { spin(0.1) }  // timing-ok: the stub answers at once; 5 s is the ceiling
    #expect(!h.sdkStopOutstanding, "the stop's reply never reached the host in the modal-panel loop")
  }
}
