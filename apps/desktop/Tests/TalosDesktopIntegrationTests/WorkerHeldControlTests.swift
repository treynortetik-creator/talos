import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor

/// A Restart the owner pressed is acknowledged by the bridge ("Restarting this thread's session..."). When every session slot stays busy the
/// supervisor holds the start and drops it after `capHold`: the thread is told once that it did not run, as the Linux supervisor tells it.
/// A message's own start that is dropped is not told here: the hub's deadline hands that message to Main. Real private tmux, the fake claude.
@Suite("Option C: a held Restart that is dropped says so", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerHeldControlTests {
  private final class Posts: @unchecked Sendable {
    private let l = NSLock()
    private var all: [(thread: String, text: String)] = []
    func add(_ t: String, _ s: String) { l.withLock { all.append((t, s)) } }
    var texts: [String] { l.withLock { all.map { "\($0.thread): \($0.text)" } } }
  }

  private final class Clock: @unchecked Sendable {
    private let l = NSLock()
    private var added: Double = 0
    var now: Double { l.withLock { Date().timeIntervalSince1970 + added } }
    func skip(_ s: Double) { l.withLock { added += s } }
  }

  /// "aa" holds the only slot and stays busy; "bb" has asked for a start with `action` and is held.
  private func held(_ action: String, hold: Double = 1) throws -> (WorkerRig, Clock, Posts) {
    let r = try WorkerRig(threads: ["aa", "bb"], maxLive: 1, scenario: "review-worker.sh", extraEnv: ["FAKE_RV_NOISE": "aa"])
    r.env["FAKE_RV_QUIET"] = r.root + "/quiet"
    let clock = Clock()
    let posts = Posts()
    r.manager(capHold: hold, busyWindow: 2.5, now: { clock.now })
    r.mgr.postNotice = { thread, text in
      posts.add(thread, text)
      return .sent
    }
    r.firstTick()
    try r.wake("aa")
    #expect(r.wait(8) { r.mgr.tickOnce(); return r.state("aa") == "busy" })
    try r.wake("bb", action: action)
    let wake = r.talosHome + "/workers/bb/wake"
    #expect(r.wait(5) { r.mgr.tickOnce(); return !FileManager.default.fileExists(atPath: wake) }, "bb's wake was taken, and held")
    return (r, clock, posts)
  }

  @Test(arguments: [
    ("restart", "Talos did not restart this thread's session"),
    ("fresh", "Talos did not start a fresh conversation for this thread"),
    ("resume", "Talos did not resume this thread's session"),
  ])
  func aRestartThatNeverGotASlotSaysItDidNotRunAndOnlyOnce(action: String, said: String) throws {
    let (r, clock, posts) = try held(action)
    defer { r.teardown() }
    #expect(posts.texts.isEmpty, "nothing is said while the hold waits: \(posts.texts)")
    clock.skip(2)  // past the 1 s hold
    for _ in 0..<6 { r.mgr.tickOnce() }
    let said1 = posts.texts.filter { $0.hasPrefix("bb: ") && $0.contains(said) }
    #expect(said1.count == 1, "the drop was not told once: \(posts.texts)")
    #expect(said1.first?.contains("every session slot stayed busy") == true, "\(said1)")
    #expect(!posts.texts.contains { $0.hasPrefix("aa: ") }, "the busy thread was told nothing")
    #expect(!r.up("bb"), "control: it never started")
    for _ in 0..<10 { r.mgr.tickOnce() }
    #expect(posts.texts.filter { $0.contains("did not") }.count == 1, "said again: \(posts.texts)")
  }

  /// A message's start that is held and dropped is the hub's to hand to Main: no line from here.
  @Test func aMessagesHoldThatIsDroppedIsNotToldByTheSupervisor() throws {
    let (r, clock, posts) = try held("pointer")
    defer { r.teardown() }
    clock.skip(2)
    for _ in 0..<6 { r.mgr.tickOnce() }
    #expect(posts.texts.filter { $0.contains("did not") }.isEmpty, "\(posts.texts)")
  }

  /// A hold that ended some other way (a start that failed, the thread left the list, an adopted pane) leaves the Restart that began it
  /// behind. A message's own held start that is dropped later must not say "did not restart": hold() starts the record afresh.
  @Test func aRestartLeftBehindByAnEarlierHoldIsNotWhatALaterMessagesDropSays() throws {
    let r = try WorkerRig(threads: ["aa", "bb"], maxLive: 1, scenario: "review-worker.sh", extraEnv: ["FAKE_RV_NOISE": "aa"])
    defer { r.teardown() }
    r.env["FAKE_RV_QUIET"] = r.root + "/quiet"
    let clock = Clock()
    let posts = Posts()
    r.manager(capHold: 1, busyWindow: 2.5, now: { clock.now })
    r.mgr.postNotice = { thread, text in
      posts.add(thread, text)
      return .sent
    }
    r.firstTick()
    try r.wake("aa")
    #expect(r.wait(8) { r.mgr.tickOnce(); return r.state("aa") == "busy" })
    var stale = WorkerManager.Runtime(entry: .init(threadId: "bb", cwd: r.agentDir))
    stale.controlHold.action = "restart"  // what the earlier hold left (nothing has cleared it)
    r.mgr.rt["bb"] = stale
    try r.wake("bb", action: "pointer")
    let wake = r.talosHome + "/workers/bb/wake"
    #expect(r.wait(5) { r.mgr.tickOnce(); return !FileManager.default.fileExists(atPath: wake) }, "bb's wake was taken, and held")
    clock.skip(2)
    for _ in 0..<6 { r.mgr.tickOnce() }
    #expect(posts.texts.filter { $0.contains("did not") }.isEmpty, "a message's drop said restart: \(posts.texts)")
  }

  /// Control: a Restart that gets its slot before the hold runs out starts, and nothing is said about a drop afterwards.
  @Test func aRestartThatGetsItsSlotInTimeSaysNothingAboutADrop() throws {
    let (r, clock, posts) = try held("restart", hold: 60)  // long enough for the busy thread to go quiet
    defer { r.teardown() }
    FileManager.default.createFile(atPath: r.root + "/quiet", contents: nil)
    #expect(r.wait(20) { r.mgr.tickOnce(); return r.up("bb") }, "bb never got the slot: \(r.why("bb"))")
    clock.skip(2)
    for _ in 0..<6 { r.mgr.tickOnce() }
    #expect(posts.texts.filter { $0.contains("did not") }.isEmpty, "\(posts.texts)")
  }
}
