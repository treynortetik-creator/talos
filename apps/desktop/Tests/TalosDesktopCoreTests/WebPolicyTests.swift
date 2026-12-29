import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("WebPolicy")
struct WebPolicyTests {
  let relay = RelayOrigin("https://relay.example.com")!
  let id = "pg_01JBF3V7Q8K2M4N6P8R0S2T4V9"
  func u(_ s: String) -> URL { URL(string: s)! }

  @Test func otherLinksOpenExternallyAndOddSchemesNeverLoad() {
    let other = u("https://example.org/page")
    #expect(WebPolicy.decide(other, relay: relay) == .openExternally(other))
    // a look-alike host and another port are not the relay
    for link in ["https://relay.example.com.evil.example/", "https://relay.example.com:8443/", "http://relay.example.com/", "mailto:a@example.com"] {
      #expect(WebPolicy.decide(u(link), relay: relay) == .openExternally(u(link)))
    }
    for bad in ["file:///etc/passwd", "javascript:alert(1)", "data:text/html,x", "talos://x", "about:blank", "ftp://x.com/a", "blob:https://relay.example.com/x"] {
      #expect(WebPolicy.decide(u(bad), relay: relay) == .deny, "\(bad)")
    }
  }

  @Test func subframesMayLoadAPublishedPagesFrameAndNoOtherPagePath() {
    for ok in ["/p/\(id)/frame", "/p/\(id)/frame?v=abc"] {
      #expect(WebPolicy.decideSubframe(u("https://relay.example.com" + ok), relay: relay) == .allow, "\(ok)")
      #expect(WebPolicy.decideLinkInFrame(u("https://relay.example.com" + ok), relay: relay, userInitiated: false) == .allow, "\(ok)")
    }
    for bad in ["/p/\(id)", "/p/\(id)/frame/x", "/p/not-a-page/frame", "/p/\(id)/frame%2F..%2F..%2F..%2Ft", "/p/\(id)/%66rame",
      "/p/../t/general", "/x/p/\(id)/frame", "/P/\(id)/frame", "/api/pages/\(id)"]
    {
      #expect(WebPolicy.decideSubframe(u("https://relay.example.com" + bad), relay: relay) == .deny, "\(bad)")
    }
    for other in ["https://evil.example/p/\(id)/frame", "http://relay.example.com/p/\(id)/frame"] {
      #expect(WebPolicy.decideSubframe(u(other), relay: relay) == .deny, "\(other)")
    }
  }

  @Test func escapedOrDottedLookAlikesOfAPagePathAreNotMatched() {
    for bad in ["/p/%70g_01JBF3V7Q8K2M4N6P8R0S2T4V9", "/p/\(id)/%64ownload", "/p/\(id)/download/x", "/p/\(id)/download/", "/p/\(id)/", "/p/\(id)/./download",
      "/p/x/../\(id)/download", "/p/not-a-page", "/p/not-a-page/download", "/p/pg_01JBF3V7Q8K2M4N6P8R0S2T4V", "/P/\(id)", "/x/p/\(id)/download",
      "/p/pg_01JBF3V7Q8K2M4N6P8R0S2T4VI/download"]
    {
      let url = u("https://relay.example.com" + bad)
      #expect(WebPolicy.decide(url, relay: relay) == .allow, "\(bad)")
      #expect(!WebPolicy.isPageDownload(url, relay: relay), "\(bad)")
    }
  }

  func sender(main: Bool = true, scheme: String? = "https", host: String? = "relay.example.com", port: Int? = nil, path: String? = "/") -> WebPolicy.Sender {
    .init(isMainFrame: main, scheme: scheme, host: host, port: port, mainFramePath: path)
  }

  @Test func theNativeHandlerAcceptsOnlyTheRelaysMainFrame() {
    #expect(WebPolicy.accepts(sender(), relay: relay))
    #expect(WebPolicy.accepts(sender(path: "/t/general"), relay: relay))
    #expect(!WebPolicy.accepts(sender(main: false), relay: relay))  // an iframe
    #expect(!WebPolicy.accepts(sender(host: "evil.example"), relay: relay))
    #expect(!WebPolicy.accepts(sender(host: ""), relay: relay))  // opaque origin (a sandboxed document)
    #expect(!WebPolicy.accepts(sender(scheme: nil, host: nil), relay: relay))
    #expect(!WebPolicy.accepts(sender(scheme: "http"), relay: relay))
    #expect(!WebPolicy.accepts(sender(port: 8443), relay: relay))
    #expect(!WebPolicy.accepts(sender(path: "/media/x/page"), relay: relay))  // an agent page loaded top-level
    #expect(!WebPolicy.accepts(sender(path: "/%6dedia/x"), relay: relay))
    #expect(!WebPolicy.accepts(sender(path: nil), relay: relay))
  }

  @Test func relayComesFromNativeConfigNeverThePage() {
    let env = "# c\nFOO=1\nexport TALOS_APP_RELAY_URL=\"https://my.relay.test/\"  \nTALOS_APP_BRIDGE=1\n"
    #expect(RelayConfig.resolve(configured: "auto", bridgeEnv: env)?.host == "my.relay.test")
    #expect(RelayConfig.resolve(configured: "https://relay.example.com", bridgeEnv: env)?.host == "my.relay.test")  // placeholder
    #expect(RelayConfig.resolve(configured: "https://set.example.net", bridgeEnv: env)?.host == "set.example.net")
    #expect(RelayConfig.resolve(configured: "auto", bridgeEnv: nil) == nil)
    #expect(RelayConfig.resolve(configured: "auto", bridgeEnv: "TALOS_APP_RELAY_URL=http://not-loopback.test") == nil)
    #expect(RelayConfig.envValue("A", in: "A=1\nA=2 # c\n") == "2")
    #expect(RelayConfig.envValue("A", in: "B=1") == nil)
  }
}
