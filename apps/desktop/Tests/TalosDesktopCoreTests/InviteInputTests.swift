import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("Invite field paste tolerance")
struct InviteInputTests {
  @Test func aBareHostGetsHttps() {
    #expect(InviteInput.normalize("relay.example.com") == "https://relay.example.com")
    #expect(InviteInput.normalize("relay.example.com/join#c=abc123") == "https://relay.example.com/join#c=abc123")
  }

  @Test func smartQuotesAndSpacesAreStrippedAndTheFragmentIsKept() {
    #expect(InviteInput.normalize("  \u{201C}https://relay.example.com/join#c=AbC-123\u{201D}  \n") == "https://relay.example.com/join#c=AbC-123")
    #expect(InviteInput.normalize("\u{2018}relay.example.com#c=x\u{2019}") == "https://relay.example.com#c=x")
    #expect(InviteInput.normalize("\"https://relay.example.com\"") == "https://relay.example.com")
    #expect(InviteInput.normalize("\u{00A0}<https://relay.example.com/join#c=q>\u{200B}") == "https://relay.example.com/join#c=q")
  }

  @Test func thePortAndHttpAreKept() {
    #expect(InviteInput.normalize("http://localhost:8787/join#c=z") == "http://localhost:8787/join#c=z")
    #expect(InviteInput.normalize("relay.example.com:8443") == "https://relay.example.com:8443")
  }

  @Test func whatIsNotALinkIsRefused() {
    for bad in ["", "   ", "\u{201C}\u{201D}", "two words", "ftp://relay.example.com", "https://", "javascript:alert(1)", "https://user:pw" + "@" + "relay.example.com"] {
      #expect(InviteInput.normalize(bad) == nil, "\(bad)")
    }
  }
}
