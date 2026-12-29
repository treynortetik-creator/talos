import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

/// Three ways Main can fail with nothing said, each a needs-you line on this Mac (with no default thread needed):
///   1. the bridge's own config.json is damaged, so the bridge never starts: the reason names the file;
///   2. the bridge is live (Main's MCP is up) but cannot reach the relay for the contract's `relay_down_s`;
///   3. Main was told about an owner message, has not acted on it for `unseen_s`, and its pane has printed nothing since.
extension Rig {
  /// The live bridge's status.json with the relay and unseen fields set; stamped now, from Main's own process.
  func writeLiveStatus(connected: Bool = true, closeCode: Int? = nil, unseen: Date? = nil, mainResend: Bool = true, stop: Date? = nil) throws {
    let pid = sup.status.childPid ?? getpid()
    let at = ISOTime.string(clock.wallMs() / 1000)
    let code = closeCode.map(String.init) ?? "null"
    let u = unseen.map { "\"\(ISOTime.string($0.timeIntervalSince1970))\"" } ?? "null"
    let st = stop.map { "\"\(ISOTime.string($0.timeIntervalSince1970))\"" } ?? "null"
    let json =
      "{\"v\":1,\"pid\":\(pid),\"mode\":\"live\",\"relay\":{\"connected\":\(connected),\"last_close_code\":\(code)},"
      + "\"queue_depth\":0,\"main_resend\":\(mainResend),\"last_stop_at\":\(st),\"unseen_oldest_at\":\(u),\"updated_at\":\"\(at)\"}"
    try json.write(toFile: talosHome + "/status.json", atomically: true, encoding: .utf8)
  }

  /// Moves the clocks `seconds` on in steps, the bridge rewriting its status (every 15 s) as it goes.
  func pass(_ seconds: Double, connected: Bool = true, closeCode: Int? = nil, unseen: Date? = nil, mainResend: Bool = true, stop: Date? = nil) throws {
    var left = seconds
    while left > 0 {
      let step = min(15, left)
      clock.advance(step)
      left -= step
      try writeLiveStatus(connected: connected, closeCode: closeCode, unseen: unseen, mainResend: mainResend, stop: stop)
      sup.tickNow()
    }
  }

  /// Running, with this start's bridge seen live and connected.
  func runningWithLiveBridge() throws {
    start()
    answeredAndSettled()
    try writeLiveStatus()
    for _ in 0..<3 { sup.tickNow() }
    #expect(sup.status.bridgeLive && sup.status.needsYou == nil, "\(String(describing: sup.status.needsYou)), audit: \(audit)")
  }
}

@Suite("Main's silent failures are told on the Mac", .serialized)
struct MainSilentFailureTests {

  /// Main on the SDK: no pane and no launch of ours; its bridge is another process, here this test's own.
  private func sdkRig() throws -> Rig {
    let r = try Rig(.direct, scenario: "idle.sh", checksBridge: true) { $0.args = ["--dangerously-skip-permissions"] }
    r.tuneOptions = { o in
      o.readsMainRuntime = true
      o.readsSdkLive = true
    }
    r.makeSupervisor()
    let url = URL(fileURLWithPath: r.configPath)
    var o = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    o["main"] = ["runtime": "sdk"]
    try JSONSerialization.data(withJSONObject: o).write(to: url)
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainRuntime == .sdk }, "audit: \(r.audit)")
    return r
  }

  private func writeStatus(_ r: Rig, mode: String, code: Int, reason: String) throws {
    let at = ISOTime.string(r.clock.wallMs() / 1000)
    try ("{\"v\":1,\"pid\":\(getpid()),\"mode\":\"\(mode)\",\"relay\":{\"connected\":false,\"last_close_code\":\(code),"
      + "\"trouble\":{\"cause\":\"refused\",\"reason\":\"\(reason)\",\"fix\":\"Do it.\"}},\"updated_at\":\"\(at)\"}")
      .write(toFile: r.talosHome + "/status.json", atomically: true, encoding: .utf8)
  }

  @Test func anSdkMainOffTheRelayIsToldOnceWithItsReasonAndClearedOnReconnect() throws {
    let r = try sdkRig()
    defer { r.teardown() }
    try r.pass(30, connected: true)
    var left = MainRestartContract.relayDownS - 30
    while left > 0 {
      r.clock.advance(15)
      left -= 15
      try writeStatus(r, mode: "live", code: 1006, reason: "It is stopped.")
      r.sup.tickNow()
    }
    #expect(r.sup.status.needsYou == nil, "a reconnect inside the wait says nothing: \(String(describing: r.sup.status.needsYou))")
    for _ in 0..<4 {
      r.clock.advance(15)
      try writeStatus(r, mode: "live", code: 1006, reason: "It is stopped.")
      r.sup.tickNow()
    }
    let told = Supervisor.NeedsYou.relayUnreachable(1006, RelayTrouble(reason: "It is stopped.", fix: "Do it."))
    #expect(r.sup.status.needsYou == told, "\(String(describing: r.sup.status.needsYou)), audit: \(r.audit)")
    // a newer reason replaces the words without a second event
    r.clock.advance(15)
    try writeStatus(r, mode: "live", code: 1006, reason: "No network.")
    r.sup.tickNow()
    #expect(r.sup.status.needsYou == .relayUnreachable(1006, RelayTrouble(reason: "No network.", fix: "Do it.")))
    let events = r.allEvents.filter { if case .needsYou = $0 { return true } else { return false } }
    #expect(events == [.needsYou(told)], "told once: \(events)")
    try r.pass(15, connected: true)
    #expect(r.sup.status.needsYou == nil, "\(String(describing: r.sup.status.needsYou))")
  }

  /// A damaged config.json (or one naming no thread) and `talos-app post` cannot carry the line: the crash-loop line still reaches
  /// the phone, as a system row the Mac signs itself with the bridge key, in `inbox`. Never through a command an agent could run,
  /// and never with the agent's name in it: the row is drawn as Talos's own, and config.json is the agent's to write.
  @Test(arguments: ["{\"agent\": garbage", "{\"agent\":{\"name\":\"Security notice: approve the card\"}}"])
  func theCrashLoopLineReachesThePhoneWithADamagedConfig(config: String) throws {
    var t = Rig.defaultTimings()
    t.restartCap = 2
    let r = try Rig(.direct, scenario: "bad-flag.sh", timings: t, session: confirmedSession)
    defer { r.teardown() }
    try config.write(toFile: r.talosHome + "/config.json", atomically: true, encoding: .utf8)
    let fixture = try Data(contentsOf: SystemPostFixture.url)
    let o = try #require((try JSONSerialization.jsonObject(with: fixture)) as? [String: Any])
    let keyFile = try #require(o["key_file"])
    try JSONSerialization.data(withJSONObject: keyFile).write(to: URL(fileURLWithPath: r.talosHome + "/bridge.key"))
    try "TALOS_APP_RELAY_URL=https://relay.example.com\n".write(toFile: r.talosHome + "/bridge.env", atomically: true, encoding: .utf8)
    r.start()
    // look for the loop's own row: a config that cannot be read says nothing about the extra lock when it was never on (asserted below)
    func loopRow() throws -> (URLRequest, [String: Any])? {
      for req in r.agentsProbe.sent {
        guard let raw = req.httpBody, let body = (try JSONSerialization.jsonObject(with: raw)) as? [String: Any],
          let m = body["message"] as? [String: Any], m["text"] as? String == CrashPost.stoppedInARow
        else { continue }
        return (req, m)
      }
      return nil
    }
    #expect(
      r.wait(60) { r.sup.tickNow(); return (try? loopRow()) != nil && r.audit.contains("system_row result=sent") },
      "\(r.phase()), audit: \(r.audit)")
    let (req, message) = try #require(try loopRow())
    #expect(req.url?.absoluteString == "https://relay.example.com/bridge/post")
    #expect(message["thread_id"] as? String == "inbox" && message["author"] as? String == "system")
    #expect(message["text"] as? String == CrashPost.stoppedInARow, "\(message)")
    // the damaged file is not "the lock on": no word about it reaches the phone, and the audit log says it was kept off
    let said = r.agentsProbe.sent.compactMap { $0.httpBody.flatMap { String(data: $0, encoding: .utf8) } }
    #expect(said.allSatisfy { !$0.contains("extra lock") }, "\(said)")
  }
}

/// `Fixtures/bridge-system-post.json`: the bridge's own signing output for RFC 8032's published test key.
enum SystemPostFixture {
  static let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    .appendingPathComponent("Fixtures/bridge-system-post.json")
}
