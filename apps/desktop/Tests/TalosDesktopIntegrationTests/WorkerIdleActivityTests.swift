import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// Idle parking follows what the session does, not what the pane repaints (docs/OPTION-C.md, "Idle"). A thread session's status line
/// ("Talos: Sonnet 5 | 7d: 20%": the one Talos sets, WorkerUsage, under the input box) repaints when usage changes, so tmux's `window_activity` moves
/// with no turn at all. The fake worker (`review-worker.sh`) repaints such a row on `FAKE_RV_STATUS`. Private tmux (`talos-test-…`,
/// never `-L talos`) and the fake claude only.
private let scenario = "review-worker.sh"

/// A tmux client on the thread's session with a tty (`script`), as the Terminals window is. Its activity time is its last key.
final class AttachedClient: @unchecked Sendable {
  private let process = Process()
  private let input = Pipe()

  init(_ r: WorkerRig, session: String = "t-trip") throws {
    #expect(Rig.pinWindowSize(socket: r.socket, session: session), "control: the window is pinned to its size")
    process.executableURL = URL(fileURLWithPath: "/usr/bin/script")
    process.arguments = ["-q", "/dev/null", Rig.tmuxPath!, "-L", r.socket, "-f", Rig.tmuxConf, "attach-session", "-t", "=\(session)"]
    process.environment = ["TERM": "xterm-256color", "PATH": "/usr/bin:/bin", "HOME": r.root + "/home"]
    process.standardInput = input
    signal(SIGPIPE, SIG_IGN)  // a key typed after the client has gone (its session was parked) is an error here, not the end of the run
    process.standardOutput = FileHandle.nullDevice
    process.standardError = FileHandle.nullDevice
    try process.run()
    #expect(r.wait(5) { !r.tmuxCmd(["list-clients", "-t", "=\(session)", "-F", "#{client_activity}"]).out.isEmpty }, "the client never attached")
  }

  /// A key from the client: it reaches the pane's tty (which does not echo it in `FAKE_RV_DEAF` mode) and moves `client_activity`.
  func type(_ s: String = "k") { try? input.fileHandleForWriting.write(contentsOf: Data(s.utf8)) }

  func stop() {
    if process.isRunning { process.terminate() }
    process.waitUntilExit()
  }
}

extension WorkerRig {
  /// tmux's own reading of the last output in the pane (`#{window_activity}`, whole seconds): what the old idle clock followed.
  func paneActivity(_ id: String = "trip") -> Double? {
    Double(tmuxCmd(["display-message", "-p", "-t", "=t-\(id):", "#{window_activity}"]).out.trimmingCharacters(in: .whitespacesAndNewlines))
  }

  /// True when, for `seconds`, the pane was repainted every second or so: the status line is the only thing moving.
  func paneKeepsRepainting(for seconds: Double, _ id: String = "trip") -> Bool {
    guard let first = paneActivity(id) else { return false }
    var seen = Set<Double>([first])
    let until = Date().addingTimeInterval(seconds)
    while Date() < until {
      if let a = paneActivity(id) { seen.insert(a) }
      usleep(250_000)
    }
    return seen.count >= Int(seconds) - 1
  }

  /// Whether the pane's tty echoes what is typed (`stty` on the pane's own tty); nil when it cannot be read.
  func paneEcho(_ id: String = "trip") -> Bool? {
    let tty = tmuxCmd(["display-message", "-p", "-t", "=t-\(id):", "#{pane_tty}"]).out.trimmingCharacters(in: .whitespacesAndNewlines)
    guard tty.hasPrefix("/dev/") else { return nil }
    let out = ProcessRunner.run(["/bin/stty", "-f", tty, "-a"], env: ["PATH": "/usr/bin:/bin"], timeout: 5)
    guard out.ok else { return nil }
    let flags = out.out.split(whereSeparator: { $0 == " " || $0 == "\n" || $0 == "\t" })
    if flags.contains("-echo") { return false }
    return flags.contains("echo") ? true : nil
  }

  /// The newest activity time of the clients attached to the thread's session (tmux's `client_activity`, whole seconds).
  func clientActivity(_ id: String = "trip") -> Double? {
    tmuxCmd(["list-clients", "-t", "=t-\(id)", "-F", "#{client_activity}"]).out.split(separator: "\n").compactMap { Double($0) }.max()
  }

  /// The screen as the pane shows it now, without the status row, which repaints on its own.
  func screenWithoutStatusRow(_ id: String = "trip") -> String {
    TmuxCommands.parseCapture(screen(id)).filter { !$0.contains("Talos: Sonnet 5 |") }.joined(separator: "\n")
  }

  /// One thread's entry in `workers.json`, as plain JSON: the keys are what the file holds, not what a type calls them.
  func rawEntry(_ id: String = "trip") -> [String: Any]? {
    guard let d = FileManager.default.contents(atPath: talosHome + "/workers.json"),
      let root = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any]
    else { return nil }
    return (root["threads"] as? [String: Any])?[id] as? [String: Any]
  }

  /// `workers.json` with this entry changed, as it is when a new copy of the app finds it.
  func editEntry(_ id: String = "trip", _ edit: (inout [String: Any]) -> Void) throws {
    let url = URL(fileURLWithPath: talosHome + "/workers.json")
    var root = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    var threads = try #require(root["threads"] as? [String: Any])
    var e = try #require(threads[id] as? [String: Any])
    edit(&e)
    threads[id] = e
    root["threads"] = threads
    try JSONSerialization.data(withJSONObject: root).write(to: url)
  }

  /// The idle limit a test is about, set only once the thing it tests is on the pane. A limit of a few seconds that runs while the
  /// test is still setting up parks the worker first on a busy machine, so a worker is started with `noIdleLimit`.
  func startIdleLimit(_ seconds: Double) { mgr.tune { $0.idleSecondsOverride = seconds } }

  static let noIdleLimit: Double = 600

  /// Stays up for `seconds`, checked every 100 ms. The message names the state if it does not.
  func staysUp(for seconds: Double, _ why: String) -> Bool { staysUp(until: Date().addingTimeInterval(seconds), why) }

  /// Stays up until `deadline`, checked every 100 ms. Only a look that came back before the deadline counts: on a busy machine one
  /// read of the state can take a second or more (it waits for a tick to end), and a park it sees after the window is not a park
  /// inside it. At least one look must come back in time, or nothing was checked.
  func staysUp(until deadline: Date, _ why: String) -> Bool {
    var looks = 0
    while Date() < deadline {
      let isUp = up("trip")
      guard Date() < deadline else { break }
      looks += 1
      if !isUp {
        Issue.record("\(why): \(String(describing: state("trip"))) \(self.why("trip"))")
        return false
      }
      usleep(100_000)
    }
    if looks == 0 { Issue.record("\(why): no look at the state came back inside the window") }
    return looks > 0
  }
}

@Suite("Idle parking follows real activity", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerIdleActivity {
  /// The bug: a pane that repaints only its status row every second, with no turn and no key, never reached the idle limit.
  @Test func aPaneThatOnlyRepaintsItsStatusLineStillParksAfterTheIdleLimit() throws {
    let r = try WorkerRig(scenario: scenario, extraEnv: ["FAKE_RV_STATUS": "1"])
    defer { r.teardown() }
    r.makeManager(idle: WorkerRig.noIdleLimit)  // this one reports its events to the rig
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") }, "\(r.why("trip"))")
    #expect(r.wait(8) { r.typedLines.count == 1 }, "the pointer never went in: \(r.why("trip"))")
    #expect(r.paneKeepsRepainting(for: 2.5), "precondition: tmux sees the pane move every second, so the old clock would never run out")
    r.startIdleLimit(3)
    #expect(r.wait(15) { r.state("trip") == "parked" }, "never parked with only the status row moving: \(r.why("trip"))")
    #expect(r.wait(5) { r.allEvents.contains(.parked(thread: "trip", reason: "idle")) }, "\(r.allEvents)")  // emitted just after the state
  }

  /// The same bug at the busy window the app runs with: tmux's output time moves with every repaint of the status line, and a window
  /// longer than the repaint gap kept the thread busy for ever, past any idle limit. The window here (4 s) is longer than the gap (1 s).
  @Test func aStatusLineRepaintDoesNotKeepAThreadBusyPastTheBusyWindow() throws {
    let r = try WorkerRig(scenario: scenario, extraEnv: ["FAKE_RV_STATUS": "1"])
    defer { r.teardown() }
    r.manager(idle: WorkerRig.noIdleLimit, busyWindow: 4)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") }, "\(r.why("trip"))")
    #expect(r.wait(8) { r.typedLines.count == 1 }, "the pointer never went in: \(r.why("trip"))")
    #expect(r.paneKeepsRepainting(for: 2.5), "precondition: tmux sees the pane move every second, inside the busy window")
    r.startIdleLimit(3)
    #expect(r.wait(25) { r.state("trip") == "parked" }, "kept busy by the status line alone: \(r.why("trip"))")
  }

  /// Control: a turn is activity. It keeps the worker up while it runs (busy), and its end starts the idle time, so the worker is not
  /// parked the moment the turn stops even though the pointer that began it is older than the limit. With the status row repainting
  /// all along, the worker then parks one idle time after the turn.
  @Test(arguments: [false, true])
  func aRealTurnKeepsTheWorkerUpAndItsEndStartsTheIdleTime(statusLine: Bool) throws {
    let r = try WorkerRig(scenario: scenario, extraEnv: statusLine ? ["FAKE_RV_STATUS": "1"] : [:])
    defer { r.teardown() }
    let turn = r.root + "/turn"
    r.env["FAKE_RV_TURN"] = turn
    r.manager(idle: WorkerRig.noIdleLimit)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") }, "\(r.why("trip"))")
    #expect(r.wait(8) { r.typedLines.count == 1 }, "the pointer never went in: \(r.why("trip"))")
    FileManager.default.createFile(atPath: turn, contents: nil)
    #expect(r.wait(15) { r.screen().contains("thinking") }, "the turn never showed: \(r.screen())")
    r.ticksPass(1)  // the manager has seen it
    r.startIdleLimit(4)
    #expect(r.staysUp(for: 6.5, "parked in the middle of a turn"), "a turn longer than the idle limit")
    let ended = Date()
    try FileManager.default.removeItem(atPath: turn)
    // past the busy window, well inside one idle time after the turn: only the turn's own activity keeps it up. The window is fixed
    // from the turn's end, so a slow look cannot carry it past the idle time (the manager sees the end no sooner than this).
    #expect(r.staysUp(until: ended.addingTimeInterval(2.5), "parked right after the turn ended"))
    #expect(r.wait(12) { r.state("trip") == "parked" }, "control: it parks once a whole idle time has passed since the turn: \(r.why("trip"))")
  }

  /// Control: a busy worker is never parked, whatever the screen shows. The noise is the same line over and over (tmux sees output; the
  /// text does not change), and the idle limit is a fraction of the run.
  @Test func aBusyWorkerIsNeverParkedEvenWhenTheScreenTextStaysTheSame() throws {
    let r = try WorkerRig(scenario: scenario, extraEnv: ["FAKE_RV_NOISE": "trip"])
    defer { r.teardown() }
    r.env["FAKE_RV_QUIET"] = r.root + "/quiet"
    r.manager(idle: WorkerRig.noIdleLimit, busyWindow: 2.5)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.state("trip") == "busy" }, "\(r.why("trip"))")
    r.startIdleLimit(1)
    #expect(r.staysUp(for: 4, "parked while output was coming"))
    FileManager.default.createFile(atPath: r.root + "/quiet", contents: nil)
    #expect(r.wait(10) { r.state("trip") == "parked" }, "control: quiet, it parks: \(r.why("trip"))")
  }

  /// Control: a pointer still owed is never idle-parked, status line or not; once it is typed the idle limit applies.
  @Test func aPointerStillOwedBlocksTheParkEvenWithAStatusLineRepainting() throws {
    let r = try WorkerRig(scenario: scenario, extraEnv: ["FAKE_RV_STATUS": "1", "FAKE_RV_ECHO_BOX": "1"])
    defer { r.teardown() }
    let gate = r.root + "/gate"
    r.env["FAKE_RV_BOX_FILE"] = gate
    r.manager(idle: 3)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") }, "\(r.why("trip"))")
    #expect(r.staysUp(for: 6.5, "parked with the pointer owed"), "twice the idle limit, no input box on the pane")
    FileManager.default.createFile(atPath: gate, contents: nil)
    #expect(r.wait(10) { r.typedLines.count == 1 }, "the line never went in: \(r.typedLines) \(r.why("trip"))")
    #expect(r.wait(10) { r.state("trip") == "parked" }, "control: nothing owed, only the status row moving, it parks: \(r.why("trip"))")
  }

  /// Control: a worker waiting on the owner (a dialog on screen) is never idle-parked; answered, it parks.
  @Test func aWorkerWaitingOnTheOwnerBlocksTheParkEvenWithAStatusLineRepainting() throws {
    let r = try WorkerRig(scenario: scenario, extraEnv: ["FAKE_RV_STATUS": String(format: "%g", 4 * waitScale)])
    defer { r.teardown() }
    let flag = r.root + "/dialog", gone = r.root + "/gone"
    r.env["FAKE_RV_DIALOG"] = flag
    r.env["FAKE_RV_DIALOG_GONE"] = gone
    // A status repaint changes the screen, and a dialog counts only once the screen has held still for `dialogSettle`, so the flag drops
    // for that long after each repaint. The busy window is what covers the gap (a repaint is output, so the worker is busy for it), as in
    // the app, where it is 15 s against a settle of 5: here the window is the longer of the two too, and shorter than the 4 s between repaints.
    // Parking needs the gap after a repaint, with the worker not busy and the screen settled without the dialog, to meet a manager tick
    // past the idle limit. Those windows run in real time, so on a loaded machine the gap was missed. Every one of them is stretched
    // by `waitScale`, as the waits are, so their ratios hold and the gap grows with the load allowance.
    r.manager(idle: WorkerRig.noIdleLimit, busyWindow: 2.5 * waitScale)
    r.mgr.tune { $0.dialogSettle = 0.5 * waitScale }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") }, "\(r.why("trip"))")
    #expect(r.wait(8) { r.typedLines.count == 1 }, "the pointer never went in: \(r.why("trip"))")
    FileManager.default.createFile(atPath: flag, contents: nil)
    #expect(r.wait(10) { r.mgr.needsYou()["trip"] != nil }, "the dialog was never flagged: \(r.mgr.needsYou())")
    r.startIdleLimit(3 * waitScale)
    #expect(r.staysUp(for: 5 * waitScale, "parked while waiting on the owner"), "more than the idle limit")
    FileManager.default.createFile(atPath: gone, contents: nil)
    #expect(r.wait(12) { r.state("trip") == "parked" }, "control: answered, it parks: \(r.why("trip"))")
  }

  /// The flag is held through repaints, whatever the busy window: the settle (2.5 s) is longer than the busy window and than the gap a
  /// repaint (every 4 s) leaves, so for ~1.5 s after each repaint the worker is not busy, the screen is unsettled and idle is past the limit.
  /// Dialog going away (a settled screen without it) ends the hold: it parks after the idle limit, no stuck flag.
  @Test(arguments: [false, true])
  func aDialogIsHeldThroughRepaintsEvenWhenRedetectionOutlastsTheBusyWindow(goesAway: Bool) throws {
    let r = try WorkerRig(scenario: scenario, extraEnv: ["FAKE_RV_STATUS": "4"])
    defer { r.teardown() }
    let flag = r.root + "/dialog", gone = r.root + "/gone"
    r.env["FAKE_RV_DIALOG"] = flag
    r.env["FAKE_RV_DIALOG_GONE"] = gone
    r.manager(idle: WorkerRig.noIdleLimit, busyWindow: 0.5)
    r.mgr.tune { $0.dialogSettle = 2.5 }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") }, "\(r.why("trip"))")
    #expect(r.wait(8) { r.typedLines.count == 1 }, "the pointer never went in: \(r.why("trip"))")
    FileManager.default.createFile(atPath: flag, contents: nil)
    #expect(r.wait(15) { r.mgr.needsYou()["trip"] != nil }, "the dialog was never flagged: \(r.mgr.needsYou())")
    r.startIdleLimit(3)
    #expect(r.staysUp(for: 10, "parked while the dialog was on screen"), "more than twice the idle limit and two repaints")
    #expect(r.mgr.needsYou()["trip"] != nil, "the flag dropped with the dialog still on screen")
    guard goesAway else { return }
    FileManager.default.createFile(atPath: gone, contents: nil)
    #expect(r.wait(15) { r.state("trip") == "parked" }, "the dialog went away but the worker never parked: \(r.why("trip"))")
    #expect(r.mgr.needsYou()["trip"] == nil, "a stuck needs-you flag")
  }

  /// A dialog drawn just before the idle limit has not held still for `dialogSettle` yet, so it is not flagged when the limit passes. It
  /// must still hold the park: here the settle (6 s) outlasts the idle limit (3 s), and drawing it under the box changes nothing the idle
  /// clock reads, so only the dialog on the screen can keep the worker up until it is flagged.
  @Test func aDialogStillSettlingWhenTheIdleLimitPassesHoldsThePark() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let flag = r.root + "/dialog"
    r.env["FAKE_RV_DIALOG"] = flag
    r.manager(idle: WorkerRig.noIdleLimit, busyWindow: 0.5)
    r.mgr.tune { $0.dialogSettle = 6 }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") }, "\(r.why("trip"))")
    #expect(r.wait(8) { r.typedLines.count == 1 }, "the pointer never went in: \(r.why("trip"))")
    FileManager.default.createFile(atPath: flag, contents: nil)
    #expect(r.wait(15) { r.screen().contains("Yes, I trust this folder") }, "the dialog was never drawn: \(r.screen())")
    r.ticksPass(1)
    r.startIdleLimit(3)
    #expect(r.staysUp(for: 8, "parked with a dialog on screen that had not settled yet"), "past the idle limit and the settle")
    #expect(r.mgr.needsYou()["trip"] != nil, "the dialog was never flagged: \(r.mgr.needsYou())")
  }

  /// A prompt nobody named, on a pane whose status line repaints faster than the settle: the screen is never still, so only "no dialog
  /// shape for `dialogSettle` running" can end the hold once the question is answered.
  @Test func aPromptHoldEndsWhenItIsGoneEvenWithAStatusLineRepaintingFasterThanTheSettle() throws {
    let r = try WorkerRig(scenario: scenario, extraEnv: ["FAKE_RV_STATUS": "1"])
    defer { r.teardown() }
    let ask = r.root + "/ask", gone = r.root + "/askgone"
    r.env["FAKE_RV_QUESTION"] = ask
    r.env["FAKE_RV_QUESTION_GONE"] = gone
    r.manager(idle: WorkerRig.noIdleLimit, busyWindow: 0.5)
    r.mgr.tune { $0.dialogSettle = 2.5 }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") }, "\(r.why("trip"))")
    #expect(r.wait(8) { r.typedLines.count == 1 }, "the pointer never went in: \(r.why("trip"))")
    FileManager.default.createFile(atPath: ask, contents: nil)
    #expect(r.wait(15) { r.mgr.needsYou()["trip"] != nil }, "the question was never flagged: \(r.mgr.needsYou())")
    r.startIdleLimit(3)
    #expect(r.staysUp(for: 6, "parked while a question was on screen"), "more than the idle limit")
    FileManager.default.createFile(atPath: gone, contents: nil)
    // two steps, each waited on by itself (a loaded runner spent one shared 15 s window): the hold ends once no dialog shape has been
    // seen for the settle, then the idle limit parks it
    #expect(r.wait(20) { r.mgr.needsYou()["trip"] == nil }, "the question never cleared: \(r.mgr.needsYou())")
    let cleared = r.why("trip")
    #expect(r.wait(20) { r.state("trip") == "parked" }, "cleared, but it never parked: \(r.why("trip")) (at the clear: \(cleared))")
  }

  /// A relaunch: the new copy takes the worker over with what the file says (the saved last activity, the last pointer, the start) and
  /// nothing the pane says: its status row has repainted a moment ago whatever the file holds. The file's times are written here, a
  /// long time ago or a few seconds ago, so no wait and no clock decides it. The limit is ten minutes.
  @Test(arguments: [
    // started, last pointer, saved last activity (seconds ago; nil = the file has none): parks at the first look?
    (3600.0, 3600.0, nil, true),
    (3600.0, 3600.0, 3600.0, true),
    (3600.0, 3600.0, 5.0, false),  // a turn that ended 5 s before the relaunch, after a pointer an hour ago
    (3600.0, 5.0, 3600.0, false),  // the pointer is the newest thing
    (5.0, 3600.0, 3600.0, false),  // just started
  ] as [(Double, Double, Double?, Bool)])
  func anAdoptedWorkerIsSeededFromTheFileAndNotFromThePane(
    startedAgo: Double, pointerAgo: Double, savedAgo: Double?, parks: Bool
  ) throws {
    let r = try WorkerRig(scenario: scenario, extraEnv: ["FAKE_RV_STATUS": "1"])
    defer { r.teardown() }
    r.manager(idle: 600)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") }, "\(r.why("trip"))")
    #expect(r.wait(8) { r.typedLines.count == 1 }, "the pointer never went in: \(r.why("trip"))")
    #expect(r.wait(3) { (r.entry("trip")?.pane_pid ?? 0) > 1 })
    r.mgr.detach()
    let now = Date().timeIntervalSince1970
    try r.editEntry {
      $0["started_at"] = ISOTime.string(now - startedAgo)
      $0["last_turn_at"] = ISOTime.string(now - pointerAgo)
      if let ago = savedAgo { $0["last_active_at"] = ISOTime.string(now - ago) } else { $0.removeValue(forKey: "last_active_at") }
    }
    #expect(r.paneKeepsRepainting(for: 2.5), "precondition: the pane is still repainting, so tmux's own activity time is a second old")
    r.manager(idle: 600)
    r.firstTick()
    r.mgr.startTicking()
    if parks {
      #expect(r.wait(10) { ["parking", "parked"].contains(r.state("trip") ?? "") }, "an adopted worker was kept by a repaint: \(r.why("trip"))")
    } else {
      #expect(r.staysUp(for: 4, "an adopted worker with recent activity in the file was parked"))
    }
  }

  /// What a relaunch will read: the last activity is in `workers.json` while the worker has a pane, follows the pointer and the screen
  /// (not the status row), and is gone from the entry once the worker is parked.
  @Test func theLastActivityIsSavedInWorkersJsonWhileThePaneIsUp() throws {
    let r = try WorkerRig(scenario: scenario, extraEnv: ["FAKE_RV_STATUS": "1"])
    defer { r.teardown() }
    r.makeManager(idle: 600)
    r.mgr.startTicking()
    let woke = Date().timeIntervalSince1970
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") }, "\(r.why("trip"))")
    #expect(r.wait(8) { r.typedLines.count == 1 }, "the pointer never went in: \(r.why("trip"))")
    // The pointer's own redraw is the last real change: wait for it to be on the pane and read by the manager, and take what it saved.
    #expect(r.wait(15) { !r.screen().contains(PointerTyper.text) }, "the box never redrew:\n\(r.screen())")
    r.ticksPass()
    let saidAt = { (r.rawEntry()?["last_active_at"] as? String).flatMap(ISOTime.parse) }
    let first = waitUntil(timeout: 15, observe: saidAt) { $0 != nil }
    #expect(first.ok, "no last_active_at in workers.json: \(String(describing: r.rawEntry()))")
    let typed = Date().timeIntervalSince1970
    // The status row repaints every second. Wait until tmux has seen it repaint 5 s past the moment the pointer was seen in, then for
    // the manager to have looked at the pane since: a status row that moved the saved activity would have put it 5 s on by then.
    let painted = waitUntil(timeout: 20, observe: { r.paneActivity() }) { ($0 ?? 0) >= (typed + 5).rounded(.up) }
    #expect(painted.ok, "precondition: the status row kept repainting after the pointer: \(painted)")
    r.ticksPass()
    let at = try #require(saidAt())
    // The pointer's own activity lies after the wake, and no repaint of the status row since has moved it: it is what it was before
    // the 5 s of repaints, however long the machine took over any of this.
    #expect(at >= woke - 1 && at == (first.last ?? nil), "saved \(at - woke) s after the wake, \(String(describing: first.last)) before the repaints; the status row must not move it")
    try r.wakeFile("trip", action: "park", reason: "control")
    #expect(r.wait(10) { r.state("trip") == "parked" }, "\(r.why("trip"))")
    #expect(r.wait(3) { r.rawEntry()?["state"] as? String == "parked" })
    #expect(r.rawEntry()?["last_active_at"] == nil, "a parked worker has no activity to carry over")
  }

  /// A new start begins the watch of the screen again: what the last run's pane looked like is not what this one is compared with.
  @Test func aStartForgetsWhatTheLastPaneLookedLike() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    r.makeManager(idle: 600)
    try r.wake("trip")
    #expect(r.wait(10) { r.mgr.tickOnce(); return r.up("trip") && r.typedLines.count == 1 }, "\(r.why("trip"))")
    try r.wakeFile("trip", action: "park", reason: "control")
    #expect(r.wait(10) { r.mgr.tickOnce(); return r.state("trip") == "parked" }, "\(r.why("trip"))")
    r.mgr.rt["trip"]?.body = "the last pane"
    r.mgr.rt["trip"]?.screenText = "the last pane"
    r.mgr.rt["trip"]?.screenSameSince = 1
    try r.wake("trip")
    // the tick that starts the session ends before the first look at its pane (`advance` runs first in a tick)
    #expect(r.wait(10) { r.mgr.tickOnce(); return r.state("trip") == "starting" }, "\(r.why("trip"))")
    #expect(r.mgr.rt["trip"]?.body == nil, "the new pane is compared with the old one")
    #expect(r.mgr.rt["trip"]?.screenText == nil)
    #expect(r.mgr.rt["trip"]?.screenSameSince == 0, "a dialog on the new pane would count as settled at once")
  }

  /// An attached client typing is the owner at the keys. The pane's tty does not echo, so the screen does not change and the status row
  /// is all that moves: only the client's activity time says the owner is there. Past the idle limit it parks once the owner stops.
  @Test func anAttachedClientTypingKeepsTheWorkerUpAndWhenItStopsTheWorkerParks() throws {
    let r = try WorkerRig(scenario: scenario, extraEnv: ["FAKE_RV_STATUS": "1"])
    defer { r.teardown() }
    let deaf = r.root + "/deaf"
    r.env["FAKE_RV_DEAF"] = deaf
    r.manager(idle: WorkerRig.noIdleLimit)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") }, "\(r.why("trip"))")
    #expect(r.wait(8) { r.typedLines.count == 1 }, "the pointer never went in: \(r.why("trip"))")
    FileManager.default.createFile(atPath: deaf, contents: nil)  // the pointer is in; from here a typed key is not drawn
    let deafened = waitUntil(timeout: 15, observe: { r.paneEcho() }) { $0 == false }
    #expect(deafened.ok, "the fake never turned its tty's echo off: \(deafened)")
    let client = try AttachedClient(r)
    defer { client.stop() }
    // precondition: a key from the client changes nothing on the screen (the status row aside), so only the client's activity time can
    // be what keeps the worker up below. The key is known to have reached tmux once the client's activity time has moved past the
    // moment it was typed (whole seconds), and the manager has looked at the pane since.
    let before = r.screenWithoutStatusRow()
    let keyAt = Date().timeIntervalSince1970
    client.type()
    let reached = waitUntil(timeout: 15, observe: { r.clientActivity() }) { ($0 ?? 0) >= keyAt.rounded(.down) }
    #expect(reached.ok, "control: the key never reached tmux: \(reached)")
    r.ticksPass(1)
    let after = r.screenWithoutStatusRow()
    #expect(!before.isEmpty && before == after, "the key was drawn:\n\(before)\n--\n\(after)")
    client.type()
    r.ticksPass(1)  // the manager has this key before the idle limit starts
    // tmux keeps a key's time in whole seconds, so a stall of the limit less one second between a key and the manager's read of it
    // parks for real: the limit is stretched as every wait is, and the keys go on for well past it.
    r.startIdleLimit(3 * waitScale)
    // Keys every 0.2 s for well past one idle time since the pointer, on the monotonic clock. tmux's activity time has reached each
    // key's second before a whole tick of the manager runs, so every look at the state is one the manager made with that key counted.
    let until = ProcessInfo.processInfo.systemUptime + 8 * waitScale
    while ProcessInfo.processInfo.systemUptime < until {
      let keyAt = Date().timeIntervalSince1970
      client.type()
      let inTmux = waitUntil(timeout: 15, observe: { r.clientActivity() }) { ($0 ?? 0) >= keyAt.rounded(.down) }
      #expect(inTmux.ok, "control: a key never reached tmux: \(inTmux)")
      r.ticksPass(1)
      #expect(r.up("trip"), "parked while a client was typing: \(r.why("trip"))")
      usleep(200_000)
    }
    #expect(r.wait(15) { r.state("trip") == "parked" }, "the client stopped typing, it is still attached: \(r.why("trip"))")
  }

  /// The client list can't be read: that is not "nobody is typing". No park until it can.
  @Test func anUnreadableClientListHoldsTheIdlePark() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let shim = try r.faultShim()
    r.manager(idle: WorkerRig.noIdleLimit, tmux: shim)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") }, "\(r.why("trip"))")
    #expect(r.wait(8) { r.typedLines.count == 1 }, "the pointer never went in: \(r.why("trip"))")
    try r.fault("list-clients", "hold")
    r.ticksPass(1)
    r.startIdleLimit(2)
    #expect(r.staysUp(for: 5, "parked with the client list unreadable"), "more than twice the idle limit")
    r.clearFault("list-clients")
    #expect(r.wait(10) { r.state("trip") == "parked" }, "control: readable again, it parks: \(r.why("trip"))")
  }
}
