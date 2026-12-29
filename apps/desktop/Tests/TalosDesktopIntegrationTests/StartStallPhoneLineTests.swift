import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

@Suite("Main start failure reaches the default thread", .serialized)
struct StartStallPhoneLineTests {
  @Test func aStartThatCannotBeMadePostsOneLineAndKeepsTheReasonOffThePhone() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh") { $0.claudePath = "/home/alex/.local/bin/claude" }
    defer { r.teardown() }
    r.start()
    #expect(r.wait(10) { r.sup.drain(); return r.phonePosts.count == 1 }, "posts: \(r.posts), audit: \(r.audit)")
    #expect(r.phonePosts.first?.hasPrefix("post general ") == true, "\(r.phonePosts)")
    #expect(!r.phonePosts.joined().contains("/home/alex"), "the reason (a path from desktop.json) stays on the Mac")
  }

  /// #2090: the Mac starts before its network is up, so the one line that says the agent could not start fails. It goes again until it is
  /// out, and then never a second time.
  @Test func aCouldNotStartLineThatFailedGoesAgainUntilItIsOut() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh") {
      $0.claudePath = "/home/alex/.local/bin/claude"
      $0.talosAppCommand = ["/nonexistent/talos-app"]  // so the Mac's own signed row carries the line
    }
    defer { r.teardown() }
    let o = try #require((try JSONSerialization.jsonObject(with: Data(contentsOf: SystemPostFixture.url))) as? [String: Any])
    try JSONSerialization.data(withJSONObject: try #require(o["key_file"])).write(to: URL(fileURLWithPath: r.talosHome + "/bridge.key"))
    try "TALOS_APP_RELAY_URL=https://relay.example.com\n".write(toFile: r.talosHome + "/bridge.env", atomically: true, encoding: .utf8)
    let said = {
      r.agentsProbe.sent.compactMap { $0.httpBody.flatMap { String(data: $0, encoding: .utf8) } }.filter { $0.contains("Talos couldn't start") }.count
    }
    r.agentsProbe.sendAnswers = [.failed, .failed]
    r.start()
    #expect(r.wait(10) { r.clock.advance(20); r.sup.tickNow(); r.sup.drain(); return said() == 3 }, "audit: \(r.audit)")
    for _ in 0..<5 { r.clock.advance(400); r.sup.tickNow(); r.sup.drain() }
    #expect(said() == 3, "two that failed and the one that went: \(r.audit)")
  }
}
