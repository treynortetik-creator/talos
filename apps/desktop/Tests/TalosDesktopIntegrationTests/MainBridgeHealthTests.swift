import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

extension Rig {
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
    // the setup screen shows the same reason and is not done
    let s = FirstStartCheck.state(r.sup.status)
    #expect(s == .failed(SupervisorNotice.bridgeNotLive("Executable not found in $PATH: \"bun\"")) && !s.isDone, "\(s)")
    #expect(s.message.contains("bun"), "the reason is on the screen")
    // and the line clears when the bridge goes live late
    try r.writeBridgeStatus()
    for _ in 0..<3 { r.sup.tickNow() }
    #expect(r.sup.status.needsYou == nil, "\(String(describing: r.sup.status.needsYou))")
  }
}
