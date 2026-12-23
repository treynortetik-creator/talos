import Testing
@testable import TalosDesktopCore

@Suite("DesktopConfig")
struct DesktopConfigTests {

  @Test func defaultsAreGenericAndSafe() {
    let c = DesktopConfig.defaults
    #expect(c.v == 1)
    #expect(c.agentDir == "~/talos-agent")
    #expect(c.relayUrl == "https://relay.example.com")
    #expect(c.autoRestart)
    #expect(c.autoConfirmRestart)
    #expect(c.args.allSatisfy { !$0.contains("/Users/") })
  }

}
