import AppKit
import Foundation
import Testing
import TalosDesktopCore

@testable import TalosDesktop
@testable import TalosSupervisor

@Suite("Forget this Mac by name: what is said and what is deleted")
struct ForgetByNameOutcomeTests {
  @Test func noRevokeWorkedSoNothingIsDeleted() {
    let o = WebController.byNameOutcome(found: 2, failed: 2)
    #expect(!o.ok && !o.wipe)
  }

  @Test func aFailureNeverShowsWhatTheProgramPrinted() {
    let o = WebController.RevokeOutcome.couldNot("revoke exit 2: Error: ENOENT /home/alex/x.json")
    #expect(!o.wipe && !o.note.contains("/home/alex/x.json"))
  }

  @Test func partialRevocationClearsTheSignIn() {
    let o = WebController.byNameOutcome(found: 3, failed: 1)
    #expect(!o.ok, "it is not reported as a clean forget")
    #expect(o.wipe, "this window's device may be one of the two that were revoked: its key must not stay looking signed in")
  }
}

// The real controller: what holds the main thread, where a thread session's line shows, and what happens when desktop.json names
// another Talos home. Runs only with TALOS_GUI_TESTS=1, on the scratch HOME `TmuxWorld.root` sets; no session is ever started.
@MainActor
@Suite("Mac: main thread and thread-session notices", .serialized, .guiExclusive, .scratchWorld, .enabled(if: guiTestsEnabled))
struct MainThreadAndNoticesGuiTests {
  @MainActor private final class World {
    let model: SupervisorController
    let store = MemoryStore()

    init() throws {
      cannotTakeTheKeyboard()
      _ = TmuxWorld.root
      TmuxWorld.hookBundle()
      try #require(SupervisorController.configPath.hasPrefix(TmuxWorld.root), "refusing to build a controller on the real config")
      try? FileManager.default.removeItem(atPath: SupervisorController.configPath)
      model = SupervisorController(store: store, socket: guiTestSocket)
      model.beginSession = { _ in false }  // no test here starts a session
    }

    func close() {
      model.workers?.detach()
      try? FileManager.default.removeItem(atPath: SupervisorController.configPath)
    }

    func settle(_ seconds: Double = 5, until done: () -> Bool) async {
      let end = Date().addingTimeInterval(seconds)
      while !done(), Date() < end { try? await Task.sleep(nanoseconds: 20_000_000) }
    }
  }

  private final class HeldQueue: @unchecked Sendable {
    private let gate = DispatchSemaphore(value: 0)
    init(_ sup: Supervisor, limit: Double = 2) {
      let gate = self.gate
      sup.q.async { _ = gate.wait(timeout: .now() + limit) }
    }
    func release() { gate.signal() }
  }

  // MARK: settings changes

  @Test func aChangeThatCannotBeSavedIsTakenBackBeforeItIsSaid() async throws {
    let w = try World()
    defer { w.close() }
    #expect(w.model.importCommand("claude --one") == nil)
    let was = w.model.configNow.autoUpdate
    var said: [Bool] = []
    let folder = SupervisorController.supportDir
    chmod(folder, 0o500)
    defer { chmod(folder, 0o700) }
    w.model.setSwitch(.autoUpdate, !was) { kept in said += [kept, w.model.configNow.autoUpdate] }
    #expect(w.model.configNow.autoUpdate != was, "shown at once")
    await w.settle { !said.isEmpty }
    #expect(said == [false, was])
    chmod(folder, 0o700)
    w.model.setSwitch(.autoUpdate, !was) { said.append($0) }
    await w.settle { said.count == 3 }
    #expect(said.last == true && w.model.configNow.autoUpdate != was)
  }

  @Test func aHotkeyRebindDoesNotWriteOverASettingStillOnItsWay() async throws {
    let w = try World()
    defer { w.close() }
    #expect(w.model.importCommand("claude --one") == nil)
    let was = w.model.supervisor.currentConfig()
    let held = HeldQueue(w.model.supervisor)
    // a toggle and a folder change that the supervisor has not applied yet, then the rebind
    w.model.saveSetting { $0.keepAwakeOnAC = !was.keepAwakeOnAC }
    #expect(w.model.useAgentFolder("/home/alex/elsewhere", launchArgs: []) == nil)
    w.model.saveComposeHotkey("cmd+shift+k")
    held.release()
    w.model.supervisor.drain()
    let after = w.model.supervisor.currentConfig()
    #expect(after.hotkeys.compose == "cmd+shift+k")
    #expect(after.keepAwakeOnAC == !was.keepAwakeOnAC && after.agentDir == "/home/alex/elsewhere", "the rebind replaced the whole config")
    let disk = try #require(try ConfigFile.load(SupervisorController.configPath))
    #expect(disk.keepAwakeOnAC == !was.keepAwakeOnAC && disk.agentDir == "/home/alex/elsewhere" && disk.hotkeys.compose == "cmd+shift+k")
  }
}

extension MainThreadAndNoticesGuiTests {
  private func quitWorld(_ w: World, replies: Replies, clock: Clock) {
    QuitCoordinator.shared.resetForTests()
    w.model.installQuitHooks()
    var h = QuitCoordinator.shared.hooks!
    h.reply = { replies.all.append($0) }
    h.uptime = { clock.now }
    QuitCoordinator.shared.hooks = h
  }

  @Test(.enabled(appTmuxMissingReason) { await appTmuxUsable() }) func quitAndStopWaitsForTheThreadSessionsAndGoesWhenTheyAreStopped() async throws {
    let w = try World()
    defer { w.close() }
    let mgr = try #require(w.model.workers)
    let replies = Replies()
    let clock = Clock()
    quitWorld(w, replies: replies, clock: clock)
    defer { QuitCoordinator.shared.resetForTests() }
    let gate = DispatchSemaphore(value: 0)
    mgr.queue.async { _ = gate.wait(timeout: .now() + 20) }
    var answer: NSApplication.TerminateReply?
    QuitCoordinator.shared.quitAndStop(terminate: { answer = QuitCoordinator.shared.shouldTerminate() })
    #expect(answer == .terminateLater)
    await pump(0.3)  // one poll is 0.2 s
    #expect(replies.all.isEmpty, "Main was never running, so only the thread sessions hold the quit")
    gate.signal()  // the tick ends; the stop runs
    await w.settle { !replies.all.isEmpty }
    #expect(mgr.isAllStopped && replies.all == [true])
  }
}

@MainActor private final class Replies { var all: [Bool] = [] }
@MainActor private final class Clock { var now: Double = 1000 }
