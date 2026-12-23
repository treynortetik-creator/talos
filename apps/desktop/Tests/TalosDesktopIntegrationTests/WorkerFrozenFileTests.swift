import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor

/// A workers.json that is there and cannot be read (no permission, a folder, torn text) is not guessed at: only a file confirmed missing,
/// or a zero-byte one, starts an empty list. Anything else freezes the supervisor: nothing written, started or stopped, the file read
/// again each beat, adopted when it reads (session ids kept). The owner is told once, in the default thread, and a thread whose saved
/// session was set aside as unreadable is never started. Real private tmux and the fake claude.
@Suite("Option C: workers.json frozen when it cannot be read", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerFrozenFileTests {
  static let sid = WorkerUnreadableRecordsTests.sidTrip
  static let noticeKind = "workers_file_unreadable"

  static func goodFile(_ r: WorkerRig) -> String {
    """
    {"v":1,"supervisor":{"pid":1,"heartbeat_at":"2026-10-30T00:00:00.000Z","workers_supported":true,"main_pane_pid":0},
     "threads":{"trip":{"state":"parked","tmux":"t-trip","cwd":"\(r.agentDir)","session_id":"\(sid)"}}}
    """
  }

  static func path(_ r: WorkerRig) -> String { r.talosHome + "/workers.json" }
  static func bytes(_ r: WorkerRig) -> Data? { FileManager.default.contents(atPath: path(r)) }
  static func beats(_ r: WorkerRig, _ n: Int = 3) {
    for _ in 0..<n {
      r.mgr.tickOnce()
      usleep(120_000)
    }
  }
  /// Past the heartbeat, so a write that was going to happen has happened.
  static func pastTheHeartbeat(_ r: WorkerRig) {
    usleep(600_000)
    r.mgr.tickOnce()
  }

  static func rig(audit: Bool = true) throws -> WorkerRig {
    let r = try WorkerRig(threads: ["trip"])
    if audit { r.mgr.tune { $0.auditLogPath = r.lookAuditPath } }
    return r
  }

  static func count(_ needle: String, in text: String) -> Int { text.components(separatedBy: needle).count - 1 }

  /// What the notice poster was asked, and whether the record was on disk by then.
  final class Posts: @unchecked Sendable {
    private let lock = NSLock()
    private var calls: [(thread: String, text: String, recorded: Bool)] = []
    private var answers: [PostOutcome]
    let home: String
    init(home: String, answers: [PostOutcome] = []) {
      self.home = home
      self.answers = answers
    }
    var all: [(thread: String, text: String, recorded: Bool)] { lock.withLock { calls } }
    func post(_ thread: String, _ text: String) -> PostOutcome {
      let rec = FileManager.default.contents(atPath: home + "/workers/" + thread + "/notice.json")
        .flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }?[WorkerFrozenFileTests.noticeKind] != nil
      return lock.withLock {
        calls.append((thread, text, rec))
        return answers.isEmpty ? .sent : answers.removeFirst()
      }
    }
  }

  static func listen(_ r: WorkerRig, _ answers: [PostOutcome] = []) -> Posts {
    let p = Posts(home: r.talosHome, answers: answers)
    r.mgr.postNotice = { p.post($0, $1) }
    return p
  }

  // MARK: what freezes it

  /// The fault: a file the app user cannot read read as "no file", and the first heartbeat replaced it (the folder is writable, so the
  /// rename succeeds) with an empty list: every saved session id lost.
  @Test func aFileNoPermissionToReadIsNeverReplaced() throws {
    let r = try Self.rig()
    defer { r.teardown() }
    try Self.goodFile(r).write(toFile: Self.path(r), atomically: true, encoding: .utf8)
    let original = try #require(Self.bytes(r))
    chmod(Self.path(r), 0)
    r.firstTick()
    try r.wake("trip")
    Self.beats(r)
    Self.pastTheHeartbeat(r)
    chmod(Self.path(r), 0o600)
    #expect(Self.bytes(r) == original, "the unreadable file was written over")
    #expect(r.starts.isEmpty, "nothing starts while it is frozen")
    #expect(Self.count("workers_file_unreadable path=", in: r.audited) == 1, "said once at the freeze: \(r.audited)")
    #expect(r.allEvents.filter { $0 == .fileUnreadable }.count == 1)
    r.mgr.stopAll()
    #expect(Self.bytes(r) == original, "Quit and stop saved over it")
  }

  @Test func aFolderWhereTheFileShouldBeFreezes() throws {
    let r = try Self.rig()
    defer { r.teardown() }
    try FileManager.default.createDirectory(atPath: Self.path(r), withIntermediateDirectories: true)
    r.firstTick()
    try r.wake("trip")
    Self.beats(r)
    Self.pastTheHeartbeat(r)
    var isDir: ObjCBool = false
    #expect(FileManager.default.fileExists(atPath: Self.path(r), isDirectory: &isDir) && isDir.boolValue)
    #expect(r.starts.isEmpty)
    #expect(Self.count("workers_file_unreadable path=", in: r.audited) == 1, "\(r.audited)")
    #expect(r.allEvents.filter { $0 == .fileUnreadable }.count == 1)
  }

  /// It reads again: adopted as a launch would, session ids kept, the supervisor unfreezes and a wake starts the thread.
  @Test func aFileThatReadsAgainIsAdoptedWithItsSessionsAndUnfreezes() throws {
    let r = try Self.rig()
    defer { r.teardown() }
    try Self.goodFile(r).write(toFile: Self.path(r), atomically: true, encoding: .utf8)
    chmod(Self.path(r), 0)
    r.firstTick()
    Self.beats(r, 2)
    #expect(r.entry("trip") == nil)
    chmod(Self.path(r), 0o600)
    r.mgr.tickOnce()
    #expect(r.entry("trip")?.session_id == Self.sid, "adopted with its session id")
    #expect(Self.count("workers_file_readable path=", in: r.audited) == 1, "\(r.audited)")
    #expect(r.allEvents.filter { $0 == .fileReadable }.count == 1, "the app is told, so its notice about the file ends")
    try r.wake("trip")
    #expect(r.wait(20) { r.mgr.tickOnce(); return r.up("trip") }, "\(r.why("trip"))")
    #expect(r.starts.count == 1, "started once the file read")
    #expect(Self.count("workers_file_unreadable path=", in: r.audited) == 1)
  }

  // MARK: zero bytes

  /// Not frozen: an empty file is no file, a fresh start at once (nothing to lose).
  @Test func anEmptyFileAtLaunchIsAFreshStart() throws {
    let r = try Self.rig()
    defer { r.teardown() }
    FileManager.default.createFile(atPath: Self.path(r), contents: Data())
    r.firstTick()
    #expect(try #require(Self.bytes(r)).count > 0, "a fresh file is written")
    #expect(!r.allEvents.contains(.fileUnreadable))
  }

  /// Once frozen, an empty read counts as missing only on 2 beats in a row: an editor that truncates and then writes is empty for a
  /// moment, and an empty list written then would replace the fix being saved.
  @Test func onceFrozenAnEmptyFileCountsAsMissingOnlyOnTheSecondBeatInARow() throws {
    let r = try Self.rig()
    defer { r.teardown() }
    try "{\"v\":1,\"threads\":".write(toFile: Self.path(r), atomically: true, encoding: .utf8)
    r.firstTick()
    try Data().write(to: URL(fileURLWithPath: Self.path(r)))
    r.mgr.tickOnce()
    #expect(try #require(Self.bytes(r)).isEmpty, "a list was written over a file that was empty for one beat")
    r.mgr.tickOnce()
    #expect(try #require(Self.bytes(r)).count > 20, "empty on two beats in a row is a missing file: a fresh list is written")
    #expect(Self.count("workers_file_readable path=", in: r.audited) == 1)
  }

  @Test func anyReadThatIsNotEmptyStartsTheCountOver() throws {
    let r = try Self.rig()
    defer { r.teardown() }
    try "{\"v\":1,\"threads\":".write(toFile: Self.path(r), atomically: true, encoding: .utf8)
    r.firstTick()
    func empty() throws { try Data().write(to: URL(fileURLWithPath: Self.path(r))) }
    func torn() throws { try "{\"v\":1,".write(toFile: Self.path(r), atomically: true, encoding: .utf8) }
    try empty()
    r.mgr.tickOnce()  // empty once
    try torn()
    r.mgr.tickOnce()  // not empty: the count starts over
    try empty()
    r.mgr.tickOnce()  // empty once again
    #expect(try #require(Self.bytes(r)).isEmpty, "the count did not start over: a list was written")
    r.mgr.tickOnce()  // the second in a row
    #expect(try #require(Self.bytes(r)).count > 20)
  }

  // MARK: the owner's notice

  @Test func theOwnerIsToldOnceInTheDefaultThreadWithTheRecordWrittenFirst() throws {
    let r = try Self.rig()
    defer { r.teardown() }
    let posts = Self.listen(r)
    try "not json".write(toFile: Self.path(r), atomically: true, encoding: .utf8)
    r.firstTick()
    #expect(r.wait(10) { r.mgr.tickOnce(); return posts.all.count == 1 })
    Self.beats(r, 6)
    let p = try #require(posts.all.first)
    #expect(posts.all.count == 1, "once")
    #expect(p.thread == "general")
    #expect(p.text == WorkersFileRead.fileNoticeText)
    #expect(p.recorded, "the record (notice.json, kind workers_file_unreadable) is written before the post")
    #expect(r.wait(5) { r.mgr.tickOnce(); return r.audited.contains("worker_notice thread=general kind=\"workers_file_unreadable\" outcome=sent") }, "\(r.audited)")
    // a restart while still frozen says nothing more
    let m2 = r.makeManager()
    m2.tune { $0.auditLogPath = r.lookAuditPath }
    m2.postNotice = { posts.post($0, $1) }
    r.firstTick(m2)
    Self.beats(r, 4)
    #expect(posts.all.count == 1, "a restart while frozen told the owner again")
  }

  @Test func aPostThatClearlyFailedIsTriedAgainThirtySecondsApartUpToThreeTimes() throws {
    let r = try Self.rig()
    defer { r.teardown() }
    r.mgr.tune { $0.noticeRetry = 0.2 }
    let posts = Self.listen(r, [.failed, .failed])
    try "not json".write(toFile: Self.path(r), atomically: true, encoding: .utf8)
    r.firstTick()
    #expect(r.wait(15) { r.mgr.tickOnce(); return posts.all.count == 3 }, "\(posts.all.count) posts")
    Self.beats(r, 6)
    #expect(posts.all.count == 3)
    #expect(!r.audited.contains("worker_notice_failed"), "the third one went")
    #expect(WorkerManager.Options(talosHome: "", agentDir: "", claudePath: "", permissionFlag: "", tmux: "", tmuxConf: "").noticeRetry == 30)
  }

  @Test func threeFailedPostsAreSaidInTheLogAndNeverTriedAgain() throws {
    let r = try Self.rig()
    defer { r.teardown() }
    r.mgr.tune { $0.noticeRetry = 0.2 }
    let posts = Self.listen(r, [.failed, .failed, .failed, .failed])
    try "not json".write(toFile: Self.path(r), atomically: true, encoding: .utf8)
    r.firstTick()
    #expect(r.wait(15) { r.mgr.tickOnce(); return r.audited.contains("worker_notice_failed thread=general kind=\"workers_file_unreadable\"") }, "\(r.audited)")
    Self.beats(r, 8)
    #expect(posts.all.count == 3, "no fourth try")
    #expect(r.allEvents.contains(.noticeFailed(thread: "general")))
  }

  /// The record goes with every good read, so a later break is told again, even after a clean restart.
  @Test func everyGoodReadForgetsTheRecordSoALaterBreakIsToldAgain() throws {
    let r = try Self.rig()
    defer { r.teardown() }
    let posts = Self.listen(r)
    try "not json".write(toFile: Self.path(r), atomically: true, encoding: .utf8)
    r.firstTick()
    #expect(r.wait(10) { r.mgr.tickOnce(); return posts.all.count == 1 })
    let record = r.talosHome + "/workers/general/notice.json"
    #expect(FileManager.default.fileExists(atPath: record))
    try Self.goodFile(r).write(toFile: Self.path(r), atomically: true, encoding: .utf8)
    r.mgr.tickOnce()
    let left = (try? JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: record))) as? [String: Any]) ?? [:]
    #expect(left[Self.noticeKind] == nil, "the record is forgotten at the good read")
    // a clean restart after a break the owner was told about: the next break is told again
    r.mgr.detach()
    try "not json".write(toFile: Self.path(r), atomically: true, encoding: .utf8)
    let m2 = r.makeManager()
    m2.postNotice = { posts.post($0, $1) }
    r.firstTick(m2)
    #expect(r.wait(10) { m2.tickOnce(); return posts.all.count == 2 }, "\(posts.all.count) posts")
  }

  /// A restart after a break that was told, with the file fixed meanwhile and no process alive to forget the record: the good read at
  /// launch forgets it, so the next break is told.
  @Test func aCleanRestartAfterATellingForgetsItAtTheFirstGoodRead() throws {
    let r = try Self.rig()
    defer { r.teardown() }
    let posts = Self.listen(r)
    try "not json".write(toFile: Self.path(r), atomically: true, encoding: .utf8)
    r.firstTick()
    #expect(r.wait(10) { r.mgr.tickOnce(); return posts.all.count == 1 })
    r.mgr.detach()
    try Self.goodFile(r).write(toFile: Self.path(r), atomically: true, encoding: .utf8)
    let m2 = r.makeManager()
    r.firstTick(m2)  // reads: forgets
    r.mgr.detach()
    try "not json".write(toFile: Self.path(r), atomically: true, encoding: .utf8)
    let m3 = r.makeManager()
    m3.postNotice = { posts.post($0, $1) }
    r.firstTick(m3)
    #expect(r.wait(10) { m3.tickOnce(); return posts.all.count == 2 }, "\(posts.all.count) posts")
  }

  // MARK: the heartbeat watchdog

  /// While frozen no heartbeat is written on purpose, so the watchdog must not call that a stall: a second, misleading alarm.
  @Test func aFrozenSupervisorIsNotAStalledOne() throws {
    let r = try Self.rig()
    defer { r.teardown() }
    r.mgr.detach()
    try "not json".write(toFile: Self.path(r), atomically: true, encoding: .utf8)
    let clock = JumpClock()
    var o = WorkerManager.Options(
      talosHome: r.talosHome, agentDir: r.agentDir, claudePath: Rig.fixtures + "/claude", permissionFlag: nil, tmux: Rig.tmuxPath!,
      tmuxConf: Rig.tmuxConf)
    o.socket = r.socket
    o.home = r.root + "/home"
    o.tick = 0.2
    o.heartbeat = 0.5
    o.auditLogPath = r.lookAuditPath
    let e = r.env
    let m = WorkerManager(options: o, probe: LiveSystem(loginEnv: { e }), baseEnv: { e }, awake: { clock.now() })
    m.heartbeatWatchdog.period = 3600
    final class Said: @unchecked Sendable { var n = 0 }
    let said = Said()
    m.heartbeatWatchdog.onStall = { _ in said.n += 1 }
    m.startTicking()
    defer { m.detach() }
    #expect(r.wait(10) { m.isActive }, "the loop took its lock")
    clock.advance(100)
    usleep(700_000)  // frozen beats go on
    #expect(m.heartbeatWatchdog.check() == .none, "a frozen supervisor is not a stalled one")
    #expect(said.n == 0)
    #expect(!r.audited.contains("workers_heartbeat stalled"))
  }

  // MARK: threads set aside as unreadable

  /// A thread whose entry was set aside is never started, whatever the wake asks, and the log says why.
  @Test(arguments: ["pointer", "resume", "restart", "fresh"])
  func aThreadSetAsideIsRefusedWithALineWhateverTheWakeAsks(action: String) throws {
    let r = try WorkerRig(threads: ["trip", "garden", "taxes"])
    defer { r.teardown() }
    r.mgr.tune { $0.auditLogPath = r.lookAuditPath }
    try WorkerUnreadableRecordsTests.write(r, WorkerUnreadableRecordsTests.threeThreads(r))
    r.firstTick()
    try r.wake("taxes", action: action)
    Self.beats(r, 3)
    #expect(r.starts.isEmpty, "\(action) started a thread whose record could not be read")
    #expect(r.entry("taxes") == nil)
    #expect(
      r.audited.contains("worker_start_refused thread=taxes why=\"its saved session is set aside as unreadable\""),
      "\(action): \(r.audited)")
    #expect(Self.count("worker_start_refused thread=taxes", in: r.audited) == 1, "said once, not every beat")
  }
}
