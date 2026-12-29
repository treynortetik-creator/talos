import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// An owed pointer survives the app going away (docs/OPTION-C.md). What is owed is the pointer line (a wake was taken, the line is
/// not typed yet) and its Enter (the text is in Claude's input box and the Enter failed). Both are in `workers.json`, so a Quit, a
/// crash or an update relaunch between taking the wake and finishing the line does not lose it. The claim deadline decides whether
/// it is still wanted: past it the hub has given the message to main, so nothing is typed, and our own text is cleared from the
/// box, but only when the box holds exactly that text.
///
/// How "the app is gone" is played: the app has no code that runs when it quits (a normal quit, a crash and an update's relaunch all
/// end the process; `QuitCoordinator` stops no worker unless it is "Quit and stop"), so `detach()`, which writes nothing, is the
/// same thing as far as the files go. `crash` also turns the heartbeat off, so the only writes the file ever got are the ones made
/// at the moment a flag changed. A fake `claude` that draws what is typed into its input box (`FAKE_RV_ECHO_BOX`) stands in for the
/// worker. Real private tmux; never `-L talos`.
private let scenario = "review-worker.sh"

/// The wall clock of the second copy of the app, set ahead to play "the claim deadline has passed". `reading` pins what it says at
/// the moment it is made (it runs on with the wall clock from there), so a deadline counted from a known wake time is decided by
/// the test's numbers and not by how long the machine took to get here. `jump` moves it on while the copy runs.
final class OwedClock: @unchecked Sendable {
  private let l = NSLock()
  private var offset: Double
  init(ahead: Double = 0) { offset = ahead }
  init(reading t: Double) { offset = t - Date().timeIntervalSince1970 }
  var now: Double { l.withLock { Date().timeIntervalSince1970 + offset } }
  func jump(_ s: Double) { l.withLock { offset += s } }
}

extension WorkerRig {
  /// The waits for a start in these tests are upper bounds, not what they are about: a start under a loaded machine (the whole
  /// suite beside it) can take longer than the rig's 8 s ready timeout, which then fails the start for no reason of the test's.
  static let owedReadyTimeout = 60.0

  /// `n` whole ticks of the installed manager have run since this was called. `tickOnce` runs on the manager's own serial queue, so
  /// when it returns, a tick the timer had started has ended too. "Nothing more is typed" is then checked after the manager has had
  /// its chances to type, not after a length of time that a busy machine can make too short.
  func ticksPass(_ n: Int = 3) {
    for _ in 0..<n { mgr.tickOnce() }
  }

  /// The supervisor's `heartbeat_at` as the file has it now.
  var heartbeatOnDisk: String? {
    guard let d = FileManager.default.contents(atPath: talosHome + "/workers.json"),
      let root = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any]
    else { return nil }
    return (root["supervisor"] as? [String: Any])?["heartbeat_at"] as? String
  }

  /// What `workers.json` says about the owed pointer, read as plain JSON: the keys are what the file holds, not what a type calls them.
  func owed(_ id: String = "trip") -> (until: String?, enter: Bool?) {
    guard let d = FileManager.default.contents(atPath: talosHome + "/workers.json"),
      let root = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any],
      let e = (root["threads"] as? [String: Any])?[id] as? [String: Any]
    else { return (nil, nil) }
    return (e["pointer_owed_until"] as? String, e["enter_owed"] as? Bool)
  }

  func screen(_ id: String = "trip") -> String { tmuxCmd(["capture-pane", "-p", "-J", "-t", "=t-\(id):"]).out }

  /// The owner typing into the pane, or clearing it again.
  func ownerTypes(_ s: String) { #expect(tmuxCmd(["send-keys", "-t", "=t-trip:", "-l", "--", s]).ok) }
  func ownerBackspaces(_ n: Int) {
    #expect(tmuxCmd(["send-keys", "-t", "=t-trip:"] + Array(repeating: "BSpace", count: n)).ok)
  }

  /// A tmux client on the thread's session with a tty (`script`), as the Terminals window is while the owner looks at it. Not a
  /// control-mode client: the remote terminal view is one, and `listClientsActivity` skips those (a view is not the owner at the
  /// keyboard), so a control client here would no longer stand for "someone who can type is attached".
  func attachClient() throws -> Process {
    #expect(Rig.pinWindowSize(socket: socket, session: "t-trip"), "control: the window is pinned to its size")
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/bin/script")
    p.arguments = ["-q", "/dev/null", Rig.tmuxPath!, "-L", socket, "-f", Rig.tmuxConf, "attach-session", "-t", "=t-trip:"]
    p.environment = env.merging(["TERM": "xterm-256color"]) { _, new in new }
    p.standardInput = Pipe()  // held open for as long as the client lives
    p.standardOutput = FileHandle.nullDevice
    p.standardError = FileHandle.nullDevice
    try p.run()
    #expect(wait(5) { !tmuxCmd(["list-clients"]).out.isEmpty }, "the client never attached")
    return p
  }

  /// The app goes away. `quit` lets one heartbeat go by first (seen on disk, not waited for by the clock); `crash` never has one.
  func appGone(_ how: String, sourceLocation: SourceLocation = #_sourceLocation) {
    if how == "quit" {
      let before = heartbeatOnDisk
      let w = waitUntil(timeout: 15, observe: { heartbeatOnDisk }) { $0 != nil && $0 != before }
      #expect(w.ok, "no heartbeat reached workers.json before the quit (was \(String(describing: before))): \(w)", sourceLocation: sourceLocation)
    }
    mgr.detach()
  }

  /// The first copy of the app: `crash` has no heartbeat, so the file is only ever written when something changed.
  func firstCopy(_ how: String, tmux: String? = nil) -> WorkerManager {
    let m = manager(tmux: tmux, readyTimeout: Self.owedReadyTimeout)
    if how == "crash" { m.tune { $0.heartbeat = 3600 } }
    return m
  }

  /// The copy that comes back: it adopts what the file says, on a wall clock that may be ahead (`ahead`), or that reads a given time
  /// as it starts (`clock`).
  func comeBack(ahead: Double = 0, clock: OwedClock? = nil, tmux: String? = nil) -> WorkerManager {
    let c = clock ?? OwedClock(ahead: ahead)
    let m = manager(tmux: tmux, readyTimeout: Self.owedReadyTimeout, now: { c.now })
    firstTick(m)
    m.startTicking()
    return m
  }
}

@Suite("An owed pointer survives the app", .serialized, .enabled(if: Rig.hasTmux))
struct PointerOwedTests {
  private let line = "trip \(PointerTyper.text)"

  /// Waits until the pointer is owed, the worker is where the test wants it, and the file says so.
  private func owedAndOnDisk(_ r: WorkerRig, phase: String) -> Bool {
    r.wait(10) {
      r.owed().until != nil && (r.fileOnDisk?.threads["trip"]?.pane_pid ?? 0) > 1
        && (phase == "starting" ? r.state("trip") == "starting" : r.up("trip"))
    }
  }

  private func gated(_ phase: String) throws -> (WorkerRig, String) {
    let r = try WorkerRig(scenario: scenario)
    let gate = r.root + "/gate"
    r.env["FAKE_RV_ECHO_BOX"] = "1"
    r.env[phase == "starting" ? "FAKE_RV_READY_FILE" : "FAKE_RV_BOX_FILE"] = gate
    return (r, gate)
  }

  /// The wake was taken; the worker is still starting, or live with no input box yet. The app goes. The pointer is typed once.
  @Test(arguments: ["starting", "noBox"])
  func anOwedPointerIsTypedOnceAfterTheAppComesBack(phase: String) throws {
    let (r, gate) = try gated(phase)
    defer { r.teardown() }
    r.firstCopy("crash").startTicking()
    try r.wake("trip")
    #expect(owedAndOnDisk(r, phase: phase), "the owed pointer never reached workers.json: \(r.why("trip")) \(r.owed())")
    #expect(r.typedLines.isEmpty)
    r.appGone("crash")
    _ = r.comeBack()
    FileManager.default.createFile(atPath: gate, contents: nil)
    #expect(r.wait(10) { r.typedLines.count == 1 }, "the owed pointer was lost: \(r.typedLines) \(r.why("trip"))")
    #expect(r.typedLines.first == line, "\(r.typedLines)")
    r.ticksPass()
    #expect(r.typedLines.count == 1, "typed more than once: \(r.typedLines)")
    #expect(r.wait(5) { r.owed().until == nil && r.owed().enter == nil }, "still owed on disk: \(r.owed())")
    #expect(r.starts.count == 1, "no second run")
  }

  /// Past the deadline the line is not wanted: it is taken out of the box (it is the only thing there), and the box is the owner's again.
  @Test func anOwedEnterPastTheDeadlineIsClearedFromTheBox() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    r.env["FAKE_RV_ECHO_BOX"] = "1"
    let shim = try r.faultShim()
    r.firstCopy("crash", tmux: shim).startTicking()
    try r.fault("Enter", "hold")
    try r.wake("trip")
    #expect(r.wait(10) { r.up("trip") && r.screen().contains(PointerTyper.text) }, "\(r.why("trip"))")
    #expect(r.wait(5) { r.owed().enter == true })
    r.appGone("crash")
    _ = r.comeBack(ahead: 700)
    #expect(r.wait(10) { !r.screen().contains(PointerTyper.text) }, "our text is still in the box:\n\(r.screen())")
    #expect(r.wait(5) { r.owed().until == nil && r.owed().enter == nil }, "\(r.owed())")
    r.ticksPass()
    #expect(r.typedLines.isEmpty, "the line went in after the deadline: \(r.typedLines)")
    // the stuck-draft bug: with our text read as the owner's, every later pointer would be held. A new message goes in at once.
    try r.wake("trip")
    #expect(r.wait(10) { r.typedLines.count == 1 }, "a later pointer was held: \(r.typedLines)")
    #expect(r.typedLines.first == line, "\(r.typedLines)")
  }

  /// The owner added to the box while the app was away. The box holds more than our line: nothing is typed, sent or cleared, and the
  /// thread shows Needs you for it and is told nothing while the message is still wanted (the hub's deadline decides, not a line).
  @Test func anOwedEnterWithMoreInTheBoxIsHeldAndShowsNeedsYouWithoutALine() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    r.env["FAKE_RV_ECHO_BOX"] = "1"
    let shim = try r.faultShim()
    r.firstCopy("crash", tmux: shim).startTicking()
    try r.fault("Enter", "hold")
    try r.wake("trip")
    #expect(r.wait(10) { r.up("trip") && r.screen().contains(PointerTyper.text) }, "\(r.why("trip"))")
    #expect(r.wait(5) { r.owed().enter == true })
    r.appGone("crash")
    r.ownerTypes(" and my own notes")
    let log = NoticeLog()
    let m = r.comeBack()
    r.trackNotices(log, on: m)
    m.tune { $0.draftNoticeAfter = 0.5 }
    #expect(r.wait(10) { m.needsYou()["trip"] == WorkerNotice.draftKind }, "\(m.needsYou())")
    r.ticksPass()
    #expect(log.all.isEmpty, "a held draft is told to the thread: \(log.all)")
    #expect(r.typedLines.isEmpty, "Enter went in on the owner's text: \(r.typedLines)")
    #expect(r.screen().contains("\(PointerTyper.text) and my own notes"), "the box was touched:\n\(r.screen())")
    // the owner clears the box: the message is still wanted, so the line is typed again and sent
    r.ownerBackspaces(PointerTyper.text.count + " and my own notes".count)
    #expect(r.wait(10) { r.typedLines.count == 1 }, "\(r.typedLines)")
    #expect(r.typedLines.first == line, "\(r.typedLines)")
    #expect(r.wait(5) { m.needsYou().isEmpty })
  }

  /// Finding 1: with a client attached the owner can type, so nothing is ever sent as Backspace. The line is held like any text, the
  /// thread is told, and once the client has gone, nothing can be in the way and the line is cleared.
  @Test func anOldLineIsNeverClearedWhileAClientIsAttached() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    r.env["FAKE_RV_ECHO_BOX"] = "1"
    let shim = try r.faultShim()
    r.firstCopy("crash", tmux: shim).startTicking()
    try r.fault("Enter", "hold")
    try r.wake("trip")
    #expect(r.wait(10) { r.up("trip") && r.screen().contains(PointerTyper.text) }, "\(r.why("trip"))")
    #expect(r.wait(5) { r.owed().enter == true })
    r.appGone("crash")
    let client = try r.attachClient()
    defer { if client.isRunning { client.terminate() } }
    let log = NoticeLog()
    let m = r.comeBack(ahead: 700)
    r.trackNotices(log, on: m)
    m.tune { $0.draftNoticeAfter = 0.5 }
    #expect(r.wait(10) { m.needsYou()["trip"] == WorkerNotice.leftoverKind }, "\(m.needsYou())")
    #expect(r.wait(5) { log.all.count == 1 }, "\(log.all)")
    #expect(log.all.first?.text == WorkerNotice.leftoverLine())
    r.ticksPass()
    #expect(r.screen().contains(PointerTyper.text), "text was cleared with a client attached:\n\(r.screen())")
    #expect(r.typedLines.isEmpty)
    client.terminate()
    #expect(r.wait(10) { !r.screen().contains(PointerTyper.text) }, "not cleared once the client had gone:\n\(r.screen())")
    #expect(r.wait(5) { r.owed().until == nil && m.needsYou().isEmpty }, "\(r.owed()) \(m.needsYou())")
    #expect(r.typedLines.isEmpty)
  }

  /// Finding 4: the wake file is gone the moment it is taken, so the file that says the pointer is owed is written then, before the
  /// start. The tmux shim copies `workers.json` as `new-session` runs.
  @Test func theOwedPointerIsOnDiskBeforeTheStartBegins() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let copy = r.root + "/at-start.json"
    let shim = r.root + "/tmux-copy"
    try """
    #!/bin/bash
    for a in "$@"; do [ "$a" = new-session ] && cp '\(r.talosHome)/workers.json' '\(copy)' 2>/dev/null; done
    exec '\(Rig.tmuxPath!)' "$@"
    """.write(toFile: shim, atomically: true, encoding: .utf8)
    chmod(shim, 0o755)
    let m = r.manager(tmux: shim)
    try r.wake("trip")
    m.tickOnce()
    let d = try #require(FileManager.default.contents(atPath: copy), "new-session never ran")
    let f = try #require(try JSONSerialization.jsonObject(with: d) as? [String: Any])
    let e = (f["threads"] as? [String: Any])?["trip"] as? [String: Any]
    #expect(e?["pointer_owed_until"] as? String != nil, "the file did not say the pointer was owed when the start began: \(String(describing: e))")
  }
}
