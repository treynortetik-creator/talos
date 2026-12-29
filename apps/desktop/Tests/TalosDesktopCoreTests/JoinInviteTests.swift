import Foundation
import Testing

@testable import TalosDesktopCore

/// What the Join field does with what was pasted, and what it hands the command.
@Suite("Join a server: the field")
struct JoinInviteTests {
  static let code = "AbCdEfGhIjKlMnOpQrSt_-"
  static let link = "https://relay.example.com/join#c=" + code

  func plan(_ s: String) -> JoinInvite.Plan? {
    if case .ready(let p) = JoinInvite.read(s) { return p }
    return nil
  }

  @Test func aBareHostAndACodeAreRebuiltIntoTheSameLinkSentOnStandardInput() throws {
    for f in ["relay.example.com " + Self.code, "\u{201C}relay.example.com\u{201D}\n" + Self.code + ".", "https://relay.example.com " + Self.code] {
      let p = try #require(plan(f), Comment(rawValue: f))
      #expect(p.input == Self.link + "\n", Comment(rawValue: f))
      #expect(p.arguments() == ["join", "--link", "-", "--json"], Comment(rawValue: f))
    }
    let p = try #require(plan("relay.example.com:8443 " + Self.code))
    #expect(p.host == "relay.example.com:8443")
    #expect(p.input == "https://relay.example.com:8443/join#c=" + Self.code + "\n")
  }

  /// The code is on standard input only: not in one argument of any form, a code that starts with "-" included.
  @Test func noArgumentEverHoldsTheCode() throws {
    let dashed = "-" + String(Self.code.dropFirst())
    for f in [Self.link, "relay.example.com " + Self.code, "relay.example.com " + dashed, "relay.example.com#c=" + dashed] {
      let p = try #require(plan(f), Comment(rawValue: f))
      for replace in [false, true] {
        for a in p.arguments(replace: replace) {
          #expect(!a.contains(Self.code.dropFirst()), Comment(rawValue: "an argument holds the code: " + a))
          #expect(!a.hasPrefix("--code") && !a.hasPrefix("--host"))
        }
      }
      #expect(p.input.contains(String(dashed.dropFirst())))
    }
    #expect(JoinInvite.undoArguments.allSatisfy { !$0.contains("c=") })
    #expect(JoinInvite.discardArguments == ["join", "--discard-unfinished", "--json"])
  }

  @Test func aPlanNeverPrintsItsCode() throws {
    let p = try #require(plan(Self.link))
    #expect(!"\(p)".contains(Self.code))
    #expect(!String(reflecting: p).contains(Self.code))
    #expect(!p.host.contains(Self.code))
    #expect(p.secrets == [Self.code])
  }
}
