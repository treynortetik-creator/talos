import AppKit
import Foundation
import Testing
import TalosDesktopCore

@testable import TalosDesktop
@testable import TalosSupervisor

/// "Forget this Mac" by name: a revoke that worked stays done whatever the next one did. Pure: no controller, no CLI.
@Suite("Forget this Mac by name: what is said and what is deleted")
struct ForgetByNameOutcomeTests {
  @Test func everyRevokeWorkedSoTheSignInGoes() {
    let o = WebController.byNameOutcome(found: 2, failed: 0)
    #expect(o.ok && o.wipe && o.note == "Disconnected 2 devices.")
    #expect(WebController.byNameOutcome(found: 1, failed: 0).note == "Disconnected 1 device.")
  }

  @Test func noRevokeWorkedSoNothingIsDeleted() {
    let o = WebController.byNameOutcome(found: 2, failed: 2)
    #expect(!o.ok && !o.wipe)
    #expect(o.note == "Talos couldn't disconnect any of the 2 devices, so nothing was deleted. Try again. \(PlainFailure.whereLine)")
  }

  @Test func aFailureNeverShowsWhatTheProgramPrinted() {
    let o = WebController.RevokeOutcome.couldNot("revoke exit 2: Error: ENOENT /home/alex/x.json")
    #expect(!o.wipe && o.note == "Talos couldn\u{2019}t disconnect this Mac. Try again. \(PlainFailure.whereLine)", "after a revoke was sent nothing is promised")
    #expect(WebController.RevokeOutcome.couldNot("not found", nothingDeleted: true).note.contains(" Nothing was deleted. "))
  }

  @Test func someWorkedSoTheCountIsSaidAndTheSignInGoes() {
    let o = WebController.byNameOutcome(found: 3, failed: 1)
    #expect(!o.ok, "it is not reported as a clean forget")
    #expect(o.wipe, "this window's device may be one of the two that were revoked: its key must not stay looking signed in")
    #expect(o.note.contains("Disconnected 2 of 3 devices") && o.note.contains("1 couldn't be disconnected"))
    #expect(!o.note.contains("nothing was"), "it must not say nothing happened")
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

    /// Lets the main actor run what was queued for it, until `done` or about `seconds` have passed.
    func settle(_ seconds: Double = 5, until done: () -> Bool) async {
      let end = Date().addingTimeInterval(seconds)
      while !done(), Date() < end { try? await Task.sleep(nanoseconds: 20_000_000) }
    }
  }

  /// Holds the supervisor's queue the way a tick in a slow tmux call does. It lets go by itself after `limit`, so code that waits
  /// on the queue from the main thread fails its timing instead of hanging the run.
  private final class HeldQueue: @unchecked Sendable {
    private let gate = DispatchSemaphore(value: 0)
    init(_ sup: Supervisor, limit: Double = 2) {
      let gate = self.gate
      sup.q.async { _ = gate.wait(timeout: .now() + limit) }
    }
    func release() { gate.signal() }
  }

  private func seconds(_ body: () -> Void) -> Double {
    let t = Date()
    body()
    return Date().timeIntervalSince(t)
  }

  // MARK: settings changes

  @Test func aSettingChangedBeforeSetupIsHeldAtOnceAndReachesTheImport() async throws {
    let w = try World()
    defer { w.close() }
    let held = HeldQueue(w.model.supervisor)
    let took = seconds { w.model.saveSetting { $0.keepAwakeOnAC = true; $0.notifyThread = "daily" } }
    #expect(took < 0.5)
    #expect(PreSetup.load(w.store)?.keepAwakeOnAC == true, "held for the next launch without waiting for the supervisor")
    #expect(!FileManager.default.fileExists(atPath: SupervisorController.configPath), "a toggle never makes the file")
    held.release()
    #expect(w.model.importCommand("claude --one") == nil)
    let c = w.model.supervisor.currentConfig()
    #expect(c.keepAwakeOnAC && c.notifyThread == "daily" && c.args == MainChannelFlag.ensured(["--one"]))
  }

  /// One Settings: a change that cannot be written is said and taken back, so no list shows what would be gone at the next launch.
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
    // and no window writes a whole config it read earlier
    let dir = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("Sources/TalosDesktop")
    for name in try FileManager.default.contentsOfDirectory(atPath: dir.path) where name != "SupervisorController.swift" {
      let src = try String(contentsOf: dir.appendingPathComponent(name), encoding: .utf8)
      #expect(!src.contains(".updateConfig("), "\(name) replaces the whole config")
    }
  }

  @Test func anImportBuildsOnWhatATickInFlightPublished() async throws {
    let w = try World()
    defer { w.close() }
    #expect(w.model.importCommand("claude --one") == nil)
    // a tick in flight that ends by publishing a new conversation id, as a start does
    let id = "11111111-2222-4333-8444-555555555555"
    let gate = DispatchSemaphore(value: 0)
    let sup = w.model.supervisor
    sup.q.async {
      _ = gate.wait(timeout: .now() + 2)
      sup.config.session.id = id
    }
    DispatchQueue.global().asyncAfter(deadline: .now() + 0.2) { gate.signal() }
    #expect(w.model.importCommand("claude --two") == nil)
    let after = w.model.supervisor.currentConfig()
    #expect(after.args == MainChannelFlag.ensured(["--two"]))
    #expect(after.session.id == id, "the import wrote a copy read before the tick ended over the tick's id")
  }

  // MARK: thread-session notices

  @Test func aThreadSessionsLineShowsWhileMainIsFineAndGoesWhenItIsAnswered() async throws {
    let w = try World()
    defer { w.close() }
    let facts = Facts()
    w.model.threadFacts = { _ in (facts.waiting, facts.failed) }
    w.model.readThreadNames = { _ in ["t_sales": "Sales"] }
    var needsYouBanners = 0
    var failedBanners: [String] = []
    w.model.onThreadNeedsYou = { needsYouBanners += 1 }
    w.model.onThreadFailed = { thread, name, code in failedBanners.append("\(thread)|\(name)|\(code)") }

    // Main runs and waits on nothing; the Sales session shows a prompt
    facts.waiting = ["t_sales": "sign in"]
    w.model.handleWorker(.needsYou(thread: "t_sales", prompt: "sign in"))
    w.model.status.phase = .running
    w.model.status.needsYou = nil
    #expect(w.model.threadNotice == ThreadNotices.waitingLine(name: "Sales", prompt: "sign in"), "\(w.model.threadNotice)")
    #expect(w.model.notice.isEmpty && w.model.liveNotice.isEmpty, "Main's own line is not used for it")
    #expect(needsYouBanners == 1)

    // answered: the once-a-second look drops the line
    facts.waiting = [:]
    w.model.refreshNow()
    #expect(w.model.threadNotice.isEmpty, "\(w.model.threadNotice)")

    // a failure is said, by name, with a banner
    facts.failed = ["t_sales"]
    w.model.handleWorker(.failed(thread: "t_sales", code: "crash_loop"))
    #expect(w.model.threadNotice == ThreadNotices.failedLine(name: "Sales", code: "crash_loop"))
    #expect(failedBanners == ["t_sales|Sales|crash_loop"])
    // Main's own events do not touch it, and it does not touch Main's
    w.model.handle(.needsYou(.dialog("folder trust")))
    #expect(w.model.notice.contains("trust this folder") && w.model.threadNotice.contains("kept stopping"))

    // the session starts again
    w.model.handleWorker(.started(thread: "t_sales", resume: true))
    #expect(w.model.threadNotice.isEmpty)
  }
}

extension MainThreadAndNoticesGuiTests {
  /// The app's own quit hooks on a real controller, with the reply and the clock taken over so nothing quits the test process.
  private func quitWorld(_ w: World, replies: Replies, clock: Clock) {
    QuitCoordinator.shared.resetForTests()
    w.model.installQuitHooks()
    var h = QuitCoordinator.shared.hooks!
    h.reply = { replies.all.append($0) }
    h.uptime = { clock.now }
    QuitCoordinator.shared.hooks = h
  }

  @Test(.enabled(appTmuxMissingReason) { await appTmuxUsable() }) func quitAndStopComesBackAtOnceWithASlowWorkerStopAndTheLimitStillFires() async throws {
    let w = try World()
    defer { w.close() }
    let mgr = try #require(w.model.workers)
    let replies = Replies()
    let clock = Clock()
    quitWorld(w, replies: replies, clock: clock)
    defer { QuitCoordinator.shared.resetForTests() }
    // the workers' queue is inside a tick that will not end for a long while (its tmux calls)
    let gate = DispatchSemaphore(value: 0)
    mgr.queue.async { _ = gate.wait(timeout: .now() + 20) }
    defer { gate.signal() }

    var answer: NSApplication.TerminateReply?
    let took = seconds {
      QuitCoordinator.shared.quitAndStop(terminate: { answer = QuitCoordinator.shared.shouldTerminate() })
    }
    #expect(took < 0.5, "Quit and stop held the main thread for \(took) s")
    #expect(answer == .terminateLater, "the quit is held: the thread sessions are not stopped yet")
    #expect(!mgr.isAllStopped)
    clock.now += 14
    await pump(0.5)
    #expect(replies.all.isEmpty, "inside the limit, still stopping")
    clock.now += 2  // past the 15 s limit, with the worker stop still stuck
    await pump(0.5)
    #expect(replies.all == [true], "the limit fires and the quit goes ahead: \(replies.all)")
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
    await pump(0.5)
    #expect(replies.all.isEmpty, "Main was never running, so only the thread sessions hold the quit")
    gate.signal()  // the tick ends; the stop runs
    await w.settle { !replies.all.isEmpty }
    #expect(mgr.isAllStopped && replies.all == [true])
  }
}

@MainActor private final class Replies { var all: [Bool] = [] }
@MainActor private final class Clock { var now: Double = 1000 }

@MainActor private final class Facts {
  var waiting: [String: String] = [:]
  var failed: Set<String> = []
}
