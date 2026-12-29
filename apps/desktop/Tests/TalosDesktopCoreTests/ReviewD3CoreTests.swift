import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("Review D3: core")
struct ReviewD3CoreTests {
  @Test func twoLinksOnOneLineSendNothing() {
    let c1 = "0123456789ABCDEFGHJKMNPQRS", c2 = "0123456789ABCDEFGHJKMNPQR1"
    var s = PairingSession(relay: RelayOrigin("https://relay.example.com"))
    #expect(s.update(screen: "https://relay.example.com/enroll#\(c1) https://relay.example.com/enroll#\(c2)\n") == nil)
  }

  @Test func aLoopbackIPv6RelayDoesNotCrashTheApp() throws {
    let r = try #require(RelayOrigin("http://[::1]:3000"))
    #expect(r.url.absoluteString.contains("::1"), "\(r.url)")
  }
}
