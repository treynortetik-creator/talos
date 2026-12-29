import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

/// Wave 0, 0.26: a worker that was in the middle of a turn when it died is started again with its turn resumed, once, within 30
/// minutes. These are the pure rules (what is recorded, when it is used, never twice in a row, which processes are reaped) and the
/// file they live in. The manager's use of them is in TalosDesktopIntegrationTests (CutTurnWorkerTests).
@Suite("Cut turn: the record, the re-run rule and the reap")
struct CutTurnTests {
  static let t0 = 1_800_000_000.0
  static let sid = "11111111-2222-4333-8444-555555555555"
  static let nonceA = String(repeating: "ab", count: 16)
  static let nonceB = String(repeating: "cd", count: 16)

  func death(
    turn: Double? = t0 - 20, at: Double = t0, nonce: String? = nonceA, why: CutTurn.Why = .crash, plan: Bool = false,
    escaped: Bool = false, session: String? = sid, mid: Bool? = nil
  ) -> CutTurn.Death {
    .init(sessionId: session, midTurn: mid ?? (turn != nil), turnStartedAt: turn, cutAt: at, nonce: nonce, why: why, planMode: plan, escaped: escaped)
  }

  @Test func aCrashMidTurnIsRecordedWithItsSessionTurnStartAndNonce() throws {
    let f = CutTurn.record(CutTurnFile(), death())
    let cut = try #require(f.pending)
    #expect(cut.session_id == Self.sid && cut.nonce == Self.nonceA && cut.why == "crash" && cut.from_rerun == false)
    #expect(ISOTime.parse(cut.turn_started_at ?? "") == Self.t0 - 20 && ISOTime.parse(cut.cut_at) == Self.t0)
  }

  @Test func nothingIsRecordedAfterEscOrInPlanMode() {
    #expect(CutTurn.record(CutTurnFile(), death(escaped: true)).pending == nil)
    #expect(CutTurn.record(CutTurnFile(), death(plan: true)).pending == nil)
  }

  @Test func aFreshSessionOrAnotherSessionIsNoRerun() {
    let f = CutTurn.record(CutTurnFile(), death())
    if case .skip = CutTurn.decide(f, sessionId: Self.sid, resuming: false, now: Self.t0 + 5) {} else { Issue.record("not --resume") }
    if case .skip = CutTurn.decide(f, sessionId: "99999999-2222-4333-8444-555555555555", resuming: true, now: Self.t0 + 5) {} else {
      Issue.record("another conversation")
    }
  }

  @Test func aRerunThatIsCutAgainDoesNotRerunAgain() throws {
    var f = CutTurn.record(CutTurnFile(), death())
    guard case .rerun(let cut) = CutTurn.decide(f, sessionId: Self.sid, resuming: true, now: Self.t0 + 60) else { throw CutTurnTestError.noRerun }
    f = CutTurn.afterConsume(f, cut: cut, newNonce: Self.nonceB)
    #expect(f.pending == nil && f.rerun == Rerun(session_id: Self.sid, nonce: Self.nonceB), "consumed: used once, remembered as running")
    // the re-run (nonce B) is cut again, mid-turn
    f = CutTurn.record(f, death(turn: Self.t0 + 61, at: Self.t0 + 100, nonce: Self.nonceB))
    #expect(f.pending?.from_rerun == true, "a cut of a re-run is marked")
    if case .skip(let why) = CutTurn.decide(f, sessionId: Self.sid, resuming: true, now: Self.t0 + 120) {
      #expect(why.contains("again"))
    } else {
      Issue.record("a re-run cut again must not run again")
    }
    // the refusal clears it, and a later cut of an ordinary start is recorded and used as always
    f = CutTurn.afterSkip(f)
    #expect(f.pending == nil && f.rerun == nil)
    f = CutTurn.record(f, death(turn: Self.t0 + 200, at: Self.t0 + 210, nonce: Self.nonceA))
    if case .rerun = CutTurn.decide(f, sessionId: Self.sid, resuming: true, now: Self.t0 + 220) {} else { Issue.record("the next cut is a fresh case") }
  }

  @Test func theFileRoundTripsAndAnUnreadableOneIsNoRerunAndSaysSo() throws {
    let dir = try Sandbox.make()
    defer { Sandbox.remove(dir) }
    let path = CutTurn.path(talosHome: dir, threadId: "trip")
    #expect(path == dir + "/workers/trip/cut-turn.json")
    #expect(CutTurn.load(path).file == CutTurnFile() && CutTurn.load(path).problem == nil, "no file is no record, and no problem")
    let f = CutTurn.record(CutTurnFile(), death())
    try CutTurn.save(f, to: path)
    #expect(CutTurn.load(path).file == f)
    try Data("{not json".utf8).write(to: URL(fileURLWithPath: path))
    let bad = CutTurn.load(path)
    #expect(bad.file == CutTurnFile() && bad.problem != nil, "a record that cannot be read is no re-run, and the caller is told")
  }

  static let turn: Int64 = 1_000_000_000_000_000  // µs
  static let pane: Int32 = 100
  func row(_ pid: Int32, ppid: Int32 = 1, pgid: Int32? = nil, sid: Int32? = nil, at: Int64, env: ProcRow.Env = .unreadable) -> ProcRow {
    .init(pid: pid, ppid: ppid, pgid: pgid ?? pid, sid: sid ?? pgid ?? pid, startUs: at, env: env)
  }
  func plan(_ snap: GroupSnapshot?, _ rows: [ProcRow], bound: Int64 = turn) -> CutTurnGroups.Plan {
    CutTurnGroups.plan(snapshot: snap, rows: rows, nonce: Self.nonceA, startedAfterUs: bound, selfPid: 9, selfPgid: 8)
  }

  @Test func aReusedLeaderPidIsNotTheGroupButItsRecordedMembersStillAre() {
    // pid 200 now belongs to another process (a different start); 201 is still the recorded member, in the recorded session
    let rows = [row(200, at: Self.turn + 99_000), row(201, pgid: 201, sid: 200, at: Self.turn + 6)]
    let snap = GroupSnapshot(nonce: Self.nonceA, pane_pid: Self.pane, groups: [.init(pgid: 200, sid: 200, leader_start_us: Self.turn + 5, members: [.init(pid: 200, start_us: Self.turn + 5), .init(pid: 201, start_us: Self.turn + 6)])])
    let p = plan(snap, rows)
    #expect(p.groups.isEmpty, "the new owner of pid 200 is not signalled as a group")
    #expect(p.pids.map(\.pid) == [201], "only the recorded member that is still that process, in that session")
  }

  @Test func aMemberOfAnotherSessionOrStartIsNeverTouched() {
    let rows = [row(201, pgid: 201, sid: 7, at: Self.turn + 6), row(202, pgid: 202, sid: 200, at: Self.turn + 4_000)]
    let snap = GroupSnapshot(nonce: Self.nonceA, pane_pid: Self.pane, groups: [.init(pgid: 200, sid: 200, leader_start_us: Self.turn + 5, members: [.init(pid: 201, start_us: Self.turn + 6), .init(pid: 202, start_us: Self.turn + 7)])])
    #expect(plan(snap, rows).pids.isEmpty)
  }

  @Test func aGroupWithAReadableMemberOfAnotherNonceIsNotSignalled() {
    for other in [ProcRow.Env.readable(Self.nonceB), .readable(nil)] {
      let rows = [row(200, at: Self.turn + 5), row(201, pgid: 200, sid: 200, at: Self.turn + 6, env: other)]
      let snap = GroupSnapshot(nonce: Self.nonceA, pane_pid: Self.pane, groups: [.init(pgid: 200, sid: 200, leader_start_us: Self.turn + 5, members: [.init(pid: 200, start_us: Self.turn + 5)])])
      let p = plan(snap, rows)
      #expect(p.groups.isEmpty && p.pids.isEmpty && !p.skipped.isEmpty, "\(other)")
    }
  }

  @Test func neverOurOwnProcessOrGroupOrPid1() {
    let rows = [
      row(9, pgid: 8, at: Self.turn + 5, env: .readable(Self.nonceA)), row(1, pgid: 1, at: Self.turn + 5, env: .readable(Self.nonceA)),
      row(800, pgid: 8, at: Self.turn + 5, env: .readable(Self.nonceA)),
    ]
    let p = plan(nil, rows)
    #expect(p.groups.isEmpty && p.pids.map(\.pid) == [800], "our own group is never signalled whole; a holder in it is a single pid")
  }
}

enum CutTurnTestError: Error { case noRerun }

typealias Rerun = CutTurn.Rerun

/// A fresh folder of the test's own under the temp base; the one thing it ever deletes is that folder.
enum Sandbox {
  static func make() throws -> String {
    let p = (TestTemp.base as NSString).appendingPathComponent("talos-cut-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(atPath: p, withIntermediateDirectories: true)
    return try TestTemp.real(p)
  }
  static func remove(_ p: String) {
    guard p.contains("/talos-cut-") else { return }
    try? FileManager.default.removeItem(atPath: p)
  }
}

/// The launch itself: the two environment names are set only for a `--resume` start that is resuming a cut turn.
@Suite("Cut turn: the worker spec")
struct CutTurnSpecTests {
  func spec(resume: Bool, cut: Bool, base: [String: String] = [:]) throws -> WorkerSpec {
    let t = try FenceTree()
    defer { t.cleanup() }
    var i = fenceInputs(t, resume: resume)
    i.baseEnv.merge(base) { _, b in b }
    i.resumeCutTurn = cut
    return try WorkerSpec.build(i)
  }

  @Test func validateRefusesTheNamesWithoutAResumeOrWithAnotherValue() throws {
    var s = try spec(resume: true, cut: true)
    s.env["CLAUDE_CODE_RESUME_REASON"] = "other"
    #expect(throws: WorkerSpec.BuildError.self) { try s.validate() }
    var f = try spec(resume: false, cut: false)
    f.env.merge(CutTurn.resumeEnv) { _, b in b }
    #expect(throws: WorkerSpec.BuildError.self) { try f.validate() }
    var half = try spec(resume: true, cut: true)
    half.env["CLAUDE_CODE_RESUME_INTERRUPTED_TURN"] = nil
    #expect(throws: WorkerSpec.BuildError.self) { try half.validate() }
  }
}

/// What the last screen says about how a turn ended: read from REAL captures (Fixtures/real-*), never from a made-up screen.
@Suite("Cut turn: the screen")
struct CutTurnScreenTests {
  static func rows(_ name: String) throws -> [String] {
    let dir = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Fixtures")
    let text = try String(contentsOf: dir.appendingPathComponent(name), encoding: .utf8)
    return text.components(separatedBy: "\n")
  }

  @Test func aToolThatPrintsTheInterruptWordsIsNotAnEsc() {
    let words = "Interrupted · What should Claude do instead?"
    for printed in ["    ⎿  \(words)", "  ⎿  \(words) (from the test log)", "  ⎿  output: \(words)", "  \(words)"] {
      let rows = ["❯ run the tests", printed, "", String(repeating: "─", count: 60), "❯ ", String(repeating: "─", count: 60), "  ⏵⏵ auto mode on"]
      #expect(!CutTurnScreen.read(rows).escaped, "\(printed)")
    }
  }
}
