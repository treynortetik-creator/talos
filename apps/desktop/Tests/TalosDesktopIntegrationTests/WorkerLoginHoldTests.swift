import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor

/// A start held for an unreadable login shell is dropped after `capHold` like a slot wait: the thread stays parked, is told once, and the
/// next message starts it once the shell reads. The wait counts on the awake clock, and each reason counts from its own start.
@Suite("Option C: a start held for the login shell", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerLoginHoldTests {
  final class Clocks: @unchecked Sendable {
    private let l = NSLock()
    private var wall: Double = 1_000_000
    private var up: Double = 5_000
    var now: Double { l.withLock { wall } }
    var awake: Double { l.withLock { up } }
    /// Time that passes with the Mac awake.
    func run(_ s: Double) { l.withLock { wall += s; up += s } }
    /// Time the Mac slept through: the wall clock moves, the awake clock does not.
    func sleep(_ s: Double) { l.withLock { wall += s } }
  }
  final class Posts: @unchecked Sendable {
    private let l = NSLock()
    private var all: [String] = []
    func add(_ t: String, _ s: String) { l.withLock { all.append("\(t): \(s)") } }
    var texts: [String] { l.withLock { all } }
  }
  final class Flag: @unchecked Sendable {
    private let l = NSLock()
    private var v = false
    var ready: Bool { get { l.withLock { v } } set { l.withLock { v = newValue } } }
  }

  struct Setup {
    let r: WorkerRig
    let m: WorkerManager
    let clocks: Clocks
    let posts = Posts()
    let login = Flag()
    var audit: String { r.root + "/supervisor.log" }
    var auditText: String { (try? String(contentsOfFile: audit, encoding: .utf8)) ?? "" }
    func tick(_ n: Int = 4) { for _ in 0..<n { m.tickOnce() } }
  }

  /// "auto" with ~/.local/bin/claude present (the fake) and a login shell that reads only when `login.ready`. `pythonOnPath` false: the
  /// permission hook's python3 is not found, which holds a start of its own (with a named claude that resolves, so only that hold fires).
  private func setup(hold: Double = 5, auto: Bool = true, pythonOnPath: Bool = true) throws -> Setup {
    let r = try WorkerRig()
    let home = r.root + "/home"
    let local = home + "/.local/bin/claude"
    try FileManager.default.createDirectory(atPath: (local as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    FileManager.default.createFile(
      atPath: local, contents: Data("#!/bin/bash\nexec '\(Rig.fixtures)/claude' \"$@\"\n".utf8), attributes: [.posixPermissions: 0o755])
    if !pythonOnPath { r.env["PATH"] = "/nonexistent-bin" }
    let clocks = Clocks()
    let m = r.manager(capHold: hold, now: { clocks.now }, awake: { clocks.awake })
    let s = Setup(r: r, m: m, clocks: clocks)
    m.tune { $0.auditLogPath = s.audit }
    let flag = s.login
    m.hasLoginEnv = { flag.ready }
    var cfg = DesktopConfig.defaults
    cfg.claudePath = auto ? "auto" : Rig.fixtures + "/claude"
    cfg.agentDir = r.agentDir
    let frozen = cfg
    let env = r.env
    m.launchSource = { WorkerManager.makeLaunchSource(frozen, loginEnv: env, home: home) }
    let posts = s.posts
    m.postNotice = { thread, text in
      posts.add(thread, text)
      return .sent
    }
    r.firstTick()
    return s
  }

  /// The thread has a record (a wake and a tick make it) and no hold: the reason tests then set holds by hand.
  private func unheld(_ s: Setup) throws {
    try s.r.wake("trip")
    s.tick()
    s.m.rt["trip"]?.heldSince = nil
    s.m.rt["trip"]?.heldWhy = .slots
  }

  private func held(_ s: Setup) throws {
    try s.r.wake("trip")
    s.tick()
    #expect(s.auditText.contains(" worker_start_held thread=trip "), "held: \(s.auditText)")
  }

  /// R1-1: past the limit the thread is not failed. It stays parked (nothing started), the reason is said once, and the next message starts
  /// it once the shell reads. The old failure was permanent: every later message went to Main.
  @Test func aLoginHoldPastTheLimitIsDroppedNotFailedAndTheNextMessageStartsIt() throws {
    let s = try setup()
    defer { s.r.teardown() }
    try held(s)
    #expect(s.posts.texts.isEmpty, "nothing is said while the hold waits: \(s.posts.texts)")
    s.clocks.run(10)  // past the 5 s hold
    s.tick(6)
    #expect(s.r.state("trip") != "failed", "failed and stays failed: \(s.r.why("trip"))")
    #expect(!s.r.up("trip"), "control: nothing started")
    let said = s.posts.texts.filter { $0.hasPrefix("trip: ") && $0.contains(WorkerManager.loginDroppedLine) }
    #expect(said.count == 1, "the reason is told once: \(s.posts.texts)")
    #expect(s.auditText.contains("worker_start_hold_dropped thread=trip") && s.auditText.contains("why=loginUnreadable"), "\(s.auditText)")
    s.tick(6)
    #expect(s.posts.texts.filter { $0.contains("login shell") }.count == 1, "said again: \(s.posts.texts)")
    // the shell reads, and the next message starts it, once
    s.login.ready = true
    try s.r.wake("trip")
    #expect(s.r.wait(15) { s.m.tickOnce(); return s.r.up("trip") }, "started by the next message: \(s.r.why("trip"))")
    #expect(s.r.starts.count == 1, "\(s.r.starts)")
  }

  /// A Mac that sleeps through the hold has not waited: the wall clock moves, the awake clock does not.
  @Test func aMacThatSleepsThroughTheHoldDoesNotEndIt() throws {
    let s = try setup()
    defer { s.r.teardown() }
    try held(s)
    s.clocks.sleep(3_600)
    s.tick(6)
    #expect(s.posts.texts.isEmpty && !s.auditText.contains("worker_start_hold_dropped"), "ended by sleep: \(s.posts.texts) \(s.auditText)")
    s.clocks.run(10)
    s.tick(6)
    #expect(s.posts.texts.contains { $0.contains(WorkerManager.loginDroppedLine) }, "ended once it was awake long enough: \(s.posts.texts)")
  }

  /// R1-3: a slot wait of 119 s that becomes a login-shell wait counts the login wait from the change, not from the first hold.
  @Test func aSlotWaitThatBecomesALoginWaitCountsTheLoginWaitFromTheChange() throws {
    let s = try setup(hold: 120)
    defer { s.r.teardown() }
    try unheld(s)
    s.m.hold("trip", resume: false, now: s.clocks.now, why: .slots)
    s.clocks.run(119)
    s.m.hold("trip", resume: false, now: s.clocks.now, why: .loginUnreadable)
    let reason = try #require(s.m.rt["trip"]?.heldWhy)
    #expect(reason.why == .loginUnreadable)
    #expect(s.m.heldWaited(reason, now: s.clocks.now) == 0, "counted from the first hold")
    s.clocks.run(3)
    #expect(s.m.heldWaited(reason, now: s.clocks.now) == 3, "not 122")
  }

  /// R1-3, the other way: a login-shell wait that becomes a slot wait counts the slot wait from the change, and the reason is the slot's.
  @Test func aLoginWaitThatBecomesASlotWaitIsASlotWaitFromTheChange() throws {
    let s = try setup(hold: 120)
    defer { s.r.teardown() }
    try unheld(s)
    s.m.hold("trip", resume: false, now: s.clocks.now, why: .loginUnreadable)
    s.clocks.run(100)
    s.m.hold("trip", resume: false, now: s.clocks.now, why: .slots)
    let reason = try #require(s.m.rt["trip"]?.heldWhy)
    #expect(reason.why == .slots, "still the login wait's reason")
    s.clocks.run(5)
    #expect(s.m.heldWaited(reason, now: s.clocks.now) == 5, "counted from the first hold")
  }

  /// R1-2: the permission hook's python3 not found while the login shell is unread is the same hold: its own reason line in the log, and
  /// the same drop (not a failure) with `why=loginUnreadable`.
  @Test func theHookPythonHoldHasItsReasonAndIsDroppedLikeTheLoginHold() throws {
    let s = try setup(auto: false, pythonOnPath: false)
    defer { s.r.teardown() }
    try s.r.wake("trip")
    s.tick()
    #expect(
      s.auditText.contains(" worker_start_held thread=trip reason=login_env_unreadable_and_python3_not_on_path"), "reason: \(s.auditText)")
    s.clocks.run(10)
    s.tick(6)
    #expect(s.r.state("trip") != "failed", "\(s.r.why("trip"))")
    #expect(s.auditText.contains("worker_start_hold_dropped thread=trip") && s.auditText.contains("why=loginUnreadable"), "\(s.auditText)")
    #expect(s.posts.texts.contains { $0.contains(WorkerManager.loginDroppedLine) }, "\(s.posts.texts)")
  }

  /// Only the tmux wait fails a thread; the slot wait and the login wait are dropped.
  @Test func onlyTheTmuxWaitHasAFailureReasonAfterTheLimit() {
    #expect(WorkerManager.heldFailure(.slots, seconds: 130) == nil)
    #expect(WorkerManager.heldFailure(.loginUnreadable, seconds: 130) == nil)
    #expect(WorkerManager.heldFailure(.tmuxUnreadable, seconds: 130)?.hasPrefix("tmux could not be read for 130 s") == true)
  }
}
