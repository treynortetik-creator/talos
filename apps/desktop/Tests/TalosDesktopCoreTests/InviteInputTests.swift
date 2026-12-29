import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("Invite field paste tolerance")
struct InviteInputTests {
  @Test func smartQuotesAndSpacesAreStrippedAndTheFragmentIsKept() {
    #expect(InviteInput.normalize("  \u{201C}https://relay.example.com/join#c=AbC-123\u{201D}  \n") == "https://relay.example.com/join#c=AbC-123")
    #expect(InviteInput.normalize("\u{2018}relay.example.com#c=x\u{2019}") == "https://relay.example.com#c=x")
    #expect(InviteInput.normalize("\"https://relay.example.com\"") == "https://relay.example.com")
    #expect(InviteInput.normalize("\u{00A0}<https://relay.example.com/join#c=q>\u{200B}") == "https://relay.example.com/join#c=q")
  }
}
