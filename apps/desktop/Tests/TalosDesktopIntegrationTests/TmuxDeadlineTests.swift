import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// The 30 s window a start or a stop waits on a silent tmux. It counts time the Mac is awake, needs several unanswered looks as well as the
/// time, looks before it gives up, and after it gave up it follows what tmux says next. Every server is a private `talos-test-*` one.
@Suite("The silent-window deadline", .serialized, .enabled(if: Rig.hasTmux))
struct TmuxDeadlineTests {
  private func rig() throws -> Rig {
    var t = Rig.defaultTimings()
    t.promptSettle = 0.6
    let r = try Rig(.tmux, scenario: "main-usage-limit.sh", env: [:], timings: t)
    r.boundedReadDeadline = 0.4
    return r
  }

  /// A second supervisor (nothing ticks it but the test) whose tmux went silent while the first one's agent keeps running: the owner pressed Start
  /// and the window has begun. `looks` ticks have each looked once and got no answer.
  private func silent(_ r: Rig, looks: Int) throws -> (s2: Supervisor, shim: TmuxUnknownTests.Shim, old: Int32) {
    r.start()
    #expect(r.wait(20) { isRunning(r.phase()) }, "\(r.phase())")
    let old = try #require(r.sup.status.childPid)
    r.sup.detach()
    let shim = try TmuxUnknownTests.Shim(r, armOn: "never", refusal: .refused)
    FileManager.default.createFile(atPath: shim.armed, contents: Data())
    r.tmuxBin = shim.path
    let s2 = r.makeSupervisor()
    s2.attachOrStart(allowColdStart: false)
    #expect(r.wait(10) { r.audit.contains("attach_unanswered") }, Comment(rawValue: r.audit))
    s2.start()
    #expect(r.wait(10) { s2.status.tmuxWait == .starting(canStartAnyway: true) }, "\(s2.status.tmuxWait)")
    for _ in 0..<looks { s2.tickNow() }
    return (s2, shim, old)
  }

  private func gaveUp(_ s: Supervisor) -> Bool { "\(s.status.phase)".contains("tmuxUnanswered") }

  /// The Mac slept inside the window: the clock the window runs on does not count the sleep, so it is not given up on at the wake.
  @Test func aLidClosedInsideTheWindowDoesNotEndIt() throws {
    let r = try rig()
    defer { r.teardown() }
    let (s2, _, _) = try silent(r, looks: 6)
    r.clock.sleep(40)
    for _ in 0..<3 { s2.tickNow() }
    #expect(!gaveUp(s2), "gave up after a sleep: \(s2.status.phase) audit: \(r.audit)")
    // still bounded: awake time and looks after the wake end it
    r.clock.advance(35)
    for _ in 0..<7 { s2.tickNow() }
    #expect(gaveUp(s2), "\(s2.status.phase) audit: \(r.audit)")
  }

  /// tmux answers on the tick that would give up: the look comes first, and the agent is found.
  @Test func theTickLooksBeforeItGivesUp() throws {
    let r = try rig()
    defer { r.teardown() }
    let (s2, shim, old) = try silent(r, looks: 6)
    shim.heal()
    r.clock.advance(35)
    s2.tickNow()
    #expect(!r.audit.contains("tmux_unanswered_gave_up"), Comment(rawValue: r.audit))
    #expect(s2.status.phase == .running && s2.status.childPid == old, "\(s2.status.phase) audit: \(r.audit)")
  }

  /// Time alone is not enough: one unanswered look in thirty seconds is not thirty seconds of silence.
  @Test func timeWithoutSeveralUnansweredLooksDoesNotEndIt() throws {
    let r = try rig()
    defer { r.teardown() }
    let (s2, _, _) = try silent(r, looks: 0)
    r.clock.advance(35)
    s2.tickNow()
    #expect(!gaveUp(s2), "one look was enough: \(s2.status.phase) audit: \(r.audit)")
    for _ in 0..<(Supervisor.unreachableReads + 1) { s2.tickNow() }
    #expect(gaveUp(s2), "\(s2.status.phase) audit: \(r.audit)")
  }

  /// After giving up, a tmux that answers "nothing runs" is not left saying "can't reach it": the menu is the plain not-started one, with Start.
  @Test func aTmuxThatSaysNothingRunsEndsTheUnreachableCard() throws {
    let r = try rig()
    defer { r.teardown() }
    let (s2, shim, _) = try silent(r, looks: 6)
    r.clock.advance(35)
    for _ in 0..<2 { s2.tickNow() }
    #expect(gaveUp(s2), "\(s2.status.phase) audit: \(r.audit)")
    _ = ProcessRunner.run([Rig.tmuxPath!, "-L", r.socket, "kill-server"], env: ["PATH": "/usr/bin:/bin"], timeout: 10)  // this test's own server
    shim.heal()
    r.clock.advance(15)
    s2.tickNow()
    #expect(s2.status.phase == .idle && s2.status.tmuxWait == .none, "\(s2.status.phase) audit: \(r.audit)")
    s2.start()
    #expect(r.wait(40) { s2.tickNow(); return r.starts.count == 2 && s2.status.phase == .running }, "\(s2.status.phase) audit: \(r.audit)")
  }
}
