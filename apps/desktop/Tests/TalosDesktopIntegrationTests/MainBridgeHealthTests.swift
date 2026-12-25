import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

/// Main must start with its Talos bridge, and the Mac must notice when it does not (the 2026-11-09 outage: Main launched with a bare PATH and a
/// thread session's identity, so `bun` was not found, the bridge never ran, and nothing said so).
///   1. Main's env: the login shell's env plus `desktop.json` `env`, PATH included, never a thread session's identity; an unreadable login
///      env falls back to the app's own environment with `desktop.json` on top, and says so in the log.
///   2. The success signal is the bridge being live (`status.json` written by the live bridge after this start), not a channels notice. A
///      missing notice is never a stop; the `noNotice` stop is only for a warning still on screen (NoNoticeRunningTests).
///   3. Main running without a live bridge after `bridgeWait`: Needs you, with the reason from Claude Code's MCP log when it can be read.
///   4. Only the Talos popup for Main's warning: no terminal opens beside it.
private func envLines(_ path: String) -> [String: String] {
  var out: [String: String] = [:]
  for l in ((try? String(contentsOfFile: path, encoding: .utf8)) ?? "").split(separator: "\n") {
    guard let eq = l.firstIndex(of: "=") else { continue }
    out[String(l[..<eq])] = String(l[l.index(after: eq)...])
  }
  return out
}

private let desktopPath = "/opt/talos/bin:/usr/bin:/bin"

extension Rig {
  var envLog: String { stateDir + "/env.log" }
  /// What the live bridge writes (`BridgeStatus`), stamped by the test's wall clock.
  /// `pid` is a process of Main's group by default (this start's bridge is Main's child).
  func writeBridgeStatus(mode: String = "live", ageSeconds: Double = 0, pid: Int32? = nil) throws {
    let pid = pid ?? sup.status.childPid ?? getpid()
    let at = ISOTime.string(clock.wallMs() / 1000 - ageSeconds)
    let json = "{\"v\":1,\"pid\":\(pid),\"mode\":\"\(mode)\",\"relay\":{\"connected\":true},\"queue_depth\":0,\"updated_at\":\"\(at)\"}"
    try json.write(toFile: talosHome + "/status.json", atomically: true, encoding: .utf8)
  }
  /// Claude Code's MCP log for the talos-app server of this agent folder.
  func writeMcpLog(_ lines: [String]) throws {
    let slug = agentDir.map { $0.isASCIILetterOrDigit ? String($0) : "-" }.joined()
    let dir = home + "/Library/Caches/claude-cli-nodejs/\(slug)/mcp-logs-talos-app"
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    try (lines.joined(separator: "\n") + "\n").write(toFile: dir + "/2026-11-09T12-00-00-000Z.jsonl", atomically: true, encoding: .utf8)
  }
  /// The Enter has been answered (auto-accept), the warning is gone, and the answered settle is over.
  func answeredAndSettled() {
    #expect(wait(30) { sup.tickNow(); return autoConfirms == 1 })
    clock.advance(20)
    for _ in 0..<5 { sup.tickNow() }
  }
}

private extension Character { var isASCIILetterOrDigit: Bool { isASCII && (isLetter || isNumber) } }

@Suite("Main starts with its bridge, and the Mac notices when it does not", .serialized)
struct MainBridgeHealthTests {
  // MARK: 1. Main's environment

  @Test(arguments: bothHosts)
  func mainGetsTheLoginEnvPlusDesktopJsonEnvAndNoThreadIdentity(kind: HostKind) throws {
    let r = try Rig(
      kind, scenario: "env-log.sh", env: ["PATH": desktopPath],
      loginExtra: [
        "MY_LOGIN_VAR": "from-login", "TALOS_APP_WORKER_THREAD": "talos", "TALOS_SESSION_ROLE": "worker",
        "TALOS_APP_WORKER_NONCE": "0123abcd", "CLAUDE_CODE_WORKER_THING": "1",
        "TELEGRAM_STATE_DIR": "/t/workers/_nochannel", "IMESSAGE_STATE_DIR": "/t/workers/_nochannel",
        "ENABLE_CLAUDEAI_MCP_SERVERS": "false",
      ])
    defer { r.teardown() }
    r.start()
    #expect(r.wait(30) { r.sup.tickNow(); return !envLines(r.envLog).isEmpty }, "audit: \(r.audit)")
    let e = envLines(r.envLog)
    #expect(e["PATH"] == desktopPath, "desktop.json env wins: \(String(describing: e["PATH"]))")
    #expect(e["MY_LOGIN_VAR"] == "from-login", "the login env is the base")
    for k in [
      "TALOS_APP_WORKER_THREAD", "TALOS_SESSION_ROLE", "TALOS_APP_WORKER_NONCE", "CLAUDE_CODE_WORKER_THING", "TELEGRAM_STATE_DIR",
      "IMESSAGE_STATE_DIR", "ENABLE_CLAUDEAI_MCP_SERVERS",
    ] {
      #expect(e[k] == nil, "\(k) leaked into Main")
    }
  }

  // MARK: 2. The success signal is the bridge, a missing notice is never a stop

  /// A pane Enter (the owner's own, nothing sent by the app) on a resumed session: the warning goes, Claude's input box is up and no notice comes. Running at once.
  @Test(.enabled(if: Rig.hasTmux))
  func aHumanEnterOnAResumedSessionIsRunningWithoutANotice() throws {
    let keys = KeyLog()
    defer { keys.remove() }
    let r = try Rig(.tmux, scenario: "dev-dialog-keys.sh", env: ["FAKE_DLG_KEYLOG": keys.path, "FAKE_RESUMED": "1"], launchConfirmed: false)
    defer { r.teardown() }
    r.start()
    // the Enter comes once the supervisor has seen the warning (it asks the owner), as a person's would: one pressed the moment the
    // warning is drawn can beat the supervisor's next look at the screen, and then this start never showed it the warning
    #expect(r.wait(30) {
      r.sup.tickNow()
      return r.screenContains(DialogMatcher.Strings.devTitle) && r.sup.status.needsYou == .confirmColdStart
    }, "\(String(describing: r.sup.status.needsYou)), audit: \(r.audit)")
    r.humanEnter()
    #expect(r.wait(30) { r.sup.tickNow(); return !r.screenContains(DialogMatcher.Strings.devTitle) })
    #expect(r.wait(30) { r.sup.tickNow(); return isRunning(r.phase()) }, "\(r.phase()), audit: \(r.audit)")
    #expect(r.wait(10) { r.audit.contains("human_confirm") }, "audit: \(r.audit)")
  }

  // MARK: 3. A running Main with no live bridge

  @Test(.enabled(if: Rig.hasTmux))
  func theBridgeNotLiveInTheWindowIsNeedsYouWithTheReasonFromTheMcpLog() throws {
    let r = try Rig(.tmux, scenario: "dev-dialog-keys.sh", env: ["FAKE_RESUMED": "1"], checksBridge: true)
    defer { r.teardown() }
    r.start()
    r.answeredAndSettled()
    #expect(isRunning(r.phase()), "\(r.phase()), audit: \(r.audit)")
    #expect(r.sup.status.needsYou == nil, "inside the window nothing is said yet: \(String(describing: r.sup.status.needsYou))")
    let sid = try #require(r.sup.status.sessionId)
    try r.writeMcpLog([
      "{\"debug\":\"Starting connection\",\"sessionId\":\"\(sid)\"}",
      "{\"error\":\"Executable not found in $PATH: \\\"bun\\\"\",\"sessionId\":\"\(sid)\"}",
      "{\"debug\":\"another session\",\"sessionId\":\"00000000-0000-4000-8000-000000000000\"}",
    ])
    r.clock.advance(70)
    for _ in 0..<3 { r.sup.tickNow() }
    #expect(
      r.sup.status.needsYou == .bridgeNotLive("Executable not found in $PATH: \"bun\""),
      "\(String(describing: r.sup.status.needsYou)), audit: \(r.audit)")
    #expect(isRunning(r.phase()), "Main is not stopped for it")
    #expect(!r.allEvents.contains(.openTerminal), "the pane tells nothing the line does not")
    #expect(r.audit.contains("needs_you why=bridge"), "audit: \(r.audit)")
    // the setup screen shows the same reason and is not done
    let s = FirstStartCheck.state(r.sup.status)
    #expect(s == .failed(SupervisorNotice.bridgeNotLive("Executable not found in $PATH: \"bun\"")) && !s.isDone, "\(s)")
    #expect(s.message.contains("bun"), "the reason is on the screen")
    // and the line clears when the bridge goes live late
    try r.writeBridgeStatus()
    for _ in 0..<3 { r.sup.tickNow() }
    #expect(r.sup.status.needsYou == nil, "\(String(describing: r.sup.status.needsYou))")
  }

  @Test(.enabled(if: Rig.hasTmux))
  func aLiveBridgeMeansNoNeedsYouAndRunning() throws {
    let r = try Rig(.tmux, scenario: "dev-dialog-keys.sh", env: ["FAKE_RESUMED": "1"], checksBridge: true)
    defer { r.teardown() }
    r.start()
    #expect(!FirstStartCheck.state(r.sup.status).isDone, "starting is not done")
    r.answeredAndSettled()
    #expect(FirstStartCheck.state(r.sup.status) == .waitingForBridge, "the warning is answered, the bridge is not up: not done yet")
    try r.writeBridgeStatus()
    // the supervisor sees the fresh status before the clock jumps, as it does within a tick of the bridge's first write on a real Mac
    r.sup.tickNow()
    r.clock.advance(70)
    // the background ticker can land here, before the bridge's next write: the status on disk is then 70 s old. Ticked on purpose so
    // that order is the one tested every run (CI 174ac391e hit it by chance under load); a bridge already seen live is not asked again
    r.sup.tickNow()
    try r.writeBridgeStatus()
    for _ in 0..<3 { r.sup.tickNow() }
    #expect(isRunning(r.phase()) && r.sup.status.needsYou == nil, "\(r.phase()) \(String(describing: r.sup.status.needsYou))")
    #expect(r.sup.status.bridgeLive && FirstStartCheck.state(r.sup.status) == .done, "\(r.sup.status)")
    #expect(!r.audit.contains("why=bridge"), "audit: \(r.audit)")
  }

  /// A status file written before this start (the previous run's, still fresh by its stamp) is not this start's bridge.
  @Test func aStatusFromBeforeThisStartIsNotTheBridge() throws {
    let r = try Rig(.direct, scenario: "dev-dialog-keys.sh", env: ["FAKE_RESUMED": "1"], checksBridge: true)
    defer { r.teardown() }
    try r.writeBridgeStatus(ageSeconds: 30)
    r.start()
    r.answeredAndSettled()
    r.clock.advance(70)
    try r.writeBridgeStatus(ageSeconds: 100)  // stamped before the start, and stale
    for _ in 0..<3 { r.sup.tickNow() }
    #expect(r.sup.status.needsYou == .bridgeNotLive(nil), "\(String(describing: r.sup.status.needsYou))")
  }

  // MARK: review fixes

  /// A resumed transcript that quotes dialog wording is conversation, not a dialog: the input box makes it ready, and a quoted warning
  /// cannot stop a healthy Main.
  @Test(.enabled(if: Rig.hasTmux))
  func aTranscriptQuotingDialogWordsIsStillReadyAndNeverStopped() throws {
    let r = try Rig(.tmux, scenario: "dev-dialog-keys.sh", env: ["FAKE_RESUMED": "1", "FAKE_QUOTES": "1"])
    defer { r.teardown() }
    r.start()
    #expect(r.wait(30) { r.sup.tickNow(); return r.autoConfirms == 1 }, "audit: \(r.audit)")
    #expect(r.wait(30) { r.sup.tickNow(); return isRunning(r.phase()) }, "\(r.phase()), audit: \(r.audit)")
    r.clock.advance(20)
    for _ in 0..<5 { r.sup.tickNow() }
    #expect(isRunning(r.phase()) && !r.audit.contains("auto_confirm_no_notice"), "\(r.phase()), audit: \(r.audit)")
  }

  // MARK: 4. Only the popup

}
