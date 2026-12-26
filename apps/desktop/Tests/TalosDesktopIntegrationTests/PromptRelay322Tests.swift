import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

@Suite("Worker prompts: the 2.1.322 sub-agent ask", .enabled(if: Rig.hasTmux))
struct WorkerPrompt322Tests {
  static let ask = "perm-subagent-rm-120x40"

  private func rig(_ extra: [String: String], clock: SkewClock? = nil) throws -> (WorkerRig, NoticeLog) {
    let r = try WorkerRig(scenario: "worker-real.sh", extraEnv: extra)
    if let clock { r.makeManager(awake: clock.read) }
    let log = NoticeLog()
    r.trackNotices(log)
    r.mgr.tune { $0.auditLogPath = r.root + "/audit.log" }
    try WorkerPromptRelayTests.named.write(toFile: r.talosHome + "/config.json", atomically: true, encoding: .utf8)
    return (r, log)
  }

  private func audit(_ r: WorkerRig) -> [String] {
    ((try? String(contentsOfFile: r.root + "/audit.log", encoding: .utf8)) ?? "").split(separator: "\n").map(String.init)
  }

  /// An attached tmux client with a tty, the way a Terminals window is one; its activity time is the attach.
  private func attach(_ r: WorkerRig) throws -> Process {
    #expect(Rig.pinWindowSize(socket: r.socket, session: "t-trip"), "control: the window is pinned to its size")
    let client = Process()
    client.executableURL = URL(fileURLWithPath: "/usr/bin/script")
    client.arguments = ["-q", "/dev/null", Rig.tmuxPath!, "-L", r.socket, "-f", Rig.tmuxConf, "attach-session", "-t", "=t-trip"]
    client.environment = ["TERM": "xterm-256color", "PATH": "/usr/bin:/bin", "HOME": r.root + "/home"]
    client.standardInput = Pipe()
    client.standardOutput = FileHandle.nullDevice
    client.standardError = FileHandle.nullDevice
    try client.run()
    #expect(r.wait(5) { !r.tmuxCmd(["list-clients", "-t", "=t-trip", "-F", "#{client_activity}"]).out.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty })
    return client
  }

  /// Nobody at the keys: the ask is announced once, and the log has the two lines Linux writes.
  @Test func theSubAgentsAskGetsItsLineAndItsAuditLines() throws {
    let (r, log) = try rig(["FAKE_REAL_START": "screen:\(Self.ask)"])
    defer { r.teardown() }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(15) { log.all.count == 1 }, "\(r.why("trip")) \(r.mgr.needsYou())")
    #expect(r.mgr.needsYou()["trip"] == "Bash command")
    #expect(log.all.first?.text == "This thread is waiting for your answer to a question from Claude. Talos could not put it on a card, so nothing was pressed and it still waits for your answer.", "\(log.all)")
    #expect(r.wait(5) { audit(r).contains { $0.contains("worker_notice thread=trip kind=\"prompt: ") && $0.hasSuffix("outcome=sent") } }, "\(audit(r))")
    #expect(audit(r).contains { $0.hasSuffix("worker_needs_you thread=trip prompt=\"Bash command\"") }, "\(audit(r))")
    usleep(1_000_000)  // timing-ok: a negative window, nothing may come in it
    #expect(log.all.count == 1, "once")
  }

  /// A client typed lately (`clientQuiet` far longer than the test), so the line is held. A TOOL prompt's hold ends at
  /// `toolPromptHoldMax`; the agent's own question keeps the hold for as long as the typing goes on. The attached client is 80x24,
  /// smaller than the ask, so the ask's header (`Bash command …`) is off the pane, as in a small Terminals window: it is still
  /// known for a tool's ask by its question and footer.
  @Test(arguments: [(ask, 2.0, true), (ask, 600.0, false), ("askuser-select", 2.0, false)])
  func typingHoldsAToolPromptsLineOnlyUpToTheCap(screen: String, cap: Double, notices: Bool) throws {
    let trigger = TestTemp.base + "prm-\(UUID().uuidString.prefix(6))"
    let (r, log) = try rig(["FAKE_REAL_START": "empty", "FAKE_REAL_SWITCH": trigger, "FAKE_REAL_THEN": screen])
    defer {
      r.teardown()
      unlink(trigger)
    }
    r.mgr.tune {
      $0.clientQuiet = 600
      $0.toolPromptHoldMax = cap
    }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.up("trip") }, "\(r.why("trip"))")
    let client = try attach(r)
    defer {
      if client.isRunning { client.terminate() }
      client.waitUntilExit()
    }
    FileManager.default.createFile(atPath: trigger, contents: nil)
    if notices {
      #expect(r.wait(15) { log.all.count == 1 }, "past the cap the thread is told: \(r.mgr.needsYou()) \(audit(r))")
      #expect(audit(r).contains { $0.contains("worker_prompt_held thread=trip prompt=") && $0.hasSuffix("why=client_typing") }, "the hold is in the log: \(audit(r))")
    } else {
      usleep(5_000_000)
      #expect(log.all.isEmpty, "\(log.all)")
      #expect(r.mgr.needsYou().isEmpty)
      #expect(audit(r).contains { $0.contains("worker_prompt_held thread=trip") }, "control: the prompt was seen and held: \(audit(r))")
    }
  }

  /// The owner answers the first ask and the sub-agent's next one shows about a second later, while the first one's flag is still
  /// held (it outlives its prompt by `dialogSettle`). The second ask gets its own line.
  @Test func aSecondAskSoonAfterTheFirstWasAnsweredGetsItsOwnLine() throws {
    let a = TestTemp.base + "prm-\(UUID().uuidString.prefix(6))", b = TestTemp.base + "prm-\(UUID().uuidString.prefix(6))"
    let (r, log) = try rig([
      "FAKE_REAL_START": "screen:bash-permission", "FAKE_REAL_SWITCH": a, "FAKE_REAL_THEN": "empty-input", "FAKE_REAL_SWITCH2": b,
      "FAKE_REAL_THEN2": Self.ask,
    ])
    defer {
      r.teardown()
      unlink(a)
      unlink(b)
    }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(15) { log.all.count == 1 }, "\(r.why("trip"))")
    r.mgr.tune { $0.dialogSettle = 4 }
    FileManager.default.createFile(atPath: a, contents: nil)  // answered: the idle box
    #expect(r.wait(5) { r.tmuxCmd(["capture-pane", "-p", "-t", "=t-trip:"]).out.contains("auto mode on") }, "control: the idle box is on the pane")
    usleep(1_000_000)  // the manager sees the idle box (the first ask is over), and its flag is still held
    #expect(r.mgr.needsYou()["trip"] == "Bash command", "control: the flag outlives the prompt")
    FileManager.default.createFile(atPath: b, contents: nil)  // the next ask, one to two seconds after the answer
    #expect(r.wait(15) { log.all.count == 2 }, "the second ask: \(log.all.map(\.text)) \(audit(r))")
    #expect(r.mgr.needsYou()["trip"] == "Bash command")
  }

  /// The ask on the pane and told, on a clock that moves only when the test says, and the two screen changes still to come: `hide` draws
  /// the other screen, `back` the same ask again. The manager looks only at `tickOnce`: its own timer would look at arbitrary moments
  /// between the clock's jumps, which no real run does (a look every second). `promptDebounce` is 0, so the wall clock never hides a
  /// second line: only the rule under test can keep it back.
  private struct ToldAsk {
    let r: WorkerRig, log: NoticeLog, clock: SkewClock
    let a: String, b: String

    func capture() -> String { r.tmuxCmd(["capture-pane", "-p", "-t", "=t-trip:"]).out }
    func onPane() -> Bool { capture().contains("Do you want to proceed") }
    /// The whole ask, drawn and holding still: the same capture twice, a moment apart, that the prompt watch reads as the prompt. Its
    /// words alone are not enough: on a loaded machine the manager's next look could catch the ask half drawn and see no prompt.
    func drawn() -> Bool {
      let one = capture()
      Thread.sleep(forTimeInterval: 0.3)
      return one == capture() && PromptDetector.detect(TmuxCommands.parseCapture(one)) != nil
    }
    func hide() {
      FileManager.default.createFile(atPath: a, contents: nil)
      #expect(r.wait(30) { !onPane() }, "control: the ask is off the pane")
    }
    func back() {
      FileManager.default.createFile(atPath: b, contents: nil)
      #expect(r.wait(30) { onPane() && drawn() }, "control: the ask is back, whole and still")
    }
    /// The lines about the ask. The wake's pointer goes into the idle box when that is the other screen, and its Enter check may post a
    /// line of its own as the ask comes back.
    var askLines: [String] { log.all.map(\.text).filter { $0.contains("a question from Claude") } }
    /// `n` looks, a second apart, the first one now.
    func look(_ n: Int) {
      for i in 0..<n {
        if i > 0 { clock.jump(1) }
        r.mgr.tickOnce()
      }
    }
    func teardown() {
      r.teardown()
      unlink(a)
      unlink(b)
    }
  }

  private func toldAsk(between: String) throws -> ToldAsk {
    let a = TestTemp.base + "prm-\(UUID().uuidString.prefix(6))", b = TestTemp.base + "prm-\(UUID().uuidString.prefix(6))"
    let clock = SkewClock(onlyJumps: true)
    let (r, log) = try rig(
      ["FAKE_REAL_START": "screen:\(Self.ask)", "FAKE_REAL_SWITCH": a, "FAKE_REAL_THEN": between, "FAKE_REAL_SWITCH2": b, "FAKE_REAL_THEN2": Self.ask],
      clock: clock)
    let t = ToldAsk(r: r, log: log, clock: clock, a: a, b: b)
    r.mgr.tune {
      $0.promptDebounce = 0
      $0.dialogSettle = 5  // the app's
      $0.tick = 3600
    }
    r.mgr.startTicking()
    do { try r.wake("trip") } catch {
      t.teardown()
      throw error
    }
    // drawn first, with the clock standing still, so a slow start uses up none of the ready timeout; then a second for each look
    #expect(r.wait(30) { r.mgr.tickOnce(); return t.onPane() && t.drawn() }, "\(r.why("trip"))")
    #expect(r.wait(30) { clock.jump(1); r.mgr.tickOnce(); return log.all.count == 1 }, "\(r.why("trip"))")
    return t
  }

  /// The same ask blinks: another screen for about 3 s (a redraw, a moment of transcript, or the idle box), then the very same prompt
  /// again, while its flag is still held. That is one ask and it keeps its one line, however long ago the line went. The test above is
  /// the other half: a DIFFERENT prompt gets its own.
  @Test func theSameAskBackAfterAThreeSecondFlickerKeepsItsOneLine() throws {
    let t = try toldAsk(between: "empty-input")
    defer { t.teardown() }
    t.hide()
    t.look(4)  // 3 s: longer than the 2 s after which the watch lets the prompt go, shorter than the flag's hold
    #expect(t.r.mgr.needsYou()["trip"] == "Bash command", "control: the flag is still held")
    t.back()
    t.look(8)  // past the settle: a second line would be posted by now
    #expect(!t.r.wait(3) { t.askLines.count != 1 }, "one ask, one line: \(t.log.all.map(\.text)) \(audit(t.r))")
    #expect(t.r.mgr.needsYou()["trip"] == "Bash command")
  }

}
