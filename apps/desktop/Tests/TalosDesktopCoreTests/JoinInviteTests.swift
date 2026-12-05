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

  @Test func aWholeLinkIsReadyAndNamesItsHost() throws {
    let p = try #require(plan(Self.link))
    #expect(p.host == "relay.example.com")
    #expect(p.confirmLine == "Join relay.example.com?")
  }

  @Test func pastedFormsAllReadTheSame() throws {
    let forms = [
      "  " + Self.link + "\n", "\u{201C}" + Self.link + "\u{201D}", "relay.example.com/join#c=" + Self.code, "<" + Self.link + ">.",
      "(" + Self.link + "),", "Relay.Example.COM#c=" + Self.code + "!?", "\u{200B}\u{00A0}" + Self.link,
    ]
    for f in forms {
      let p = try #require(plan(f), Comment(rawValue: f))
      #expect(p.input == Self.link + "\n", Comment(rawValue: f))
      #expect(p.arguments() == ["join", "--link", "-", "--json"], Comment(rawValue: f))
    }
  }

  @Test func theLinkIsRebuiltNotPassedAsPasted() throws {
    let p = try #require(plan("\u{201C}Relay.Example.COM:443/Join/#c=" + Self.code + "\u{201D}."))
    #expect(p.input == Self.link + "\n")
    #expect(p.arguments() == ["join", "--link", "-", "--json"])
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

  @Test func replaceIsAddedOnlyWhenAsked() throws {
    let p = try #require(plan(Self.link))
    #expect(!p.arguments().contains("--replace"))
    #expect(p.arguments(replace: true) == ["join", "--link", "-", "--replace", "--json"])
    #expect(JoinInvite.undoArguments == ["join", "--undo", "--json"])
  }

  @Test func textThatIsNotAnInviteIsSaidSo() {
    #expect(JoinInvite.read("") == .empty)
    #expect(JoinInvite.read("  \n\u{200B} ") == .empty)
    for bad in ["please join my server", "/Users/alex/agent", "http://relay.example.com/join#c=" + Self.code, "relay.example.com short", "a b c"] {
      #expect(JoinInvite.read(bad) == .notALink, Comment(rawValue: bad))
    }
    #expect(JoinInvite.read("relay.example.com") == .noCode(host: "relay.example.com"))
    #expect(JoinInvite.read("https://relay.example.com/join") == .noCode(host: "relay.example.com"))
  }

  @Test func aPlanNeverPrintsItsCode() throws {
    let p = try #require(plan(Self.link))
    #expect(!"\(p)".contains(Self.code))
    #expect(!String(reflecting: p).contains(Self.code))
    #expect(!p.confirmLine.contains(Self.code))
    #expect(p.secrets == [Self.code])
  }
}

@Suite("Join a server: the code is never shown")
struct JoinRedactTests {
  static let code = JoinInviteTests.code

  @Test func aLinkLosesItsFragment() {
    #expect(!JoinRedact.text("see " + JoinInviteTests.link + " ok").contains(Self.code))
    #expect(JoinRedact.text("https://relay.example.com/join#c=" + Self.code) == "https://relay.example.com/join#c=" + JoinRedact.mark)
    #expect(!JoinRedact.text("#C=" + Self.code).contains(Self.code))
  }

  @Test func anArgumentListLosesItsCode() {
    #expect(JoinRedact.text("talos-app join --host relay.example.com --code " + Self.code + " --json") == "talos-app join --host relay.example.com --code \(JoinRedact.mark) --json")
    #expect(!JoinRedact.text("--code=" + Self.code).contains(Self.code))
  }

  @Test func aKnownCodeGoesWhereverItStands() {
    let t = JoinRedact.text("the server said " + Self.code + " is bad, and " + Self.code + " again", secrets: [Self.code])
    #expect(!t.contains(Self.code))
    #expect(t.contains(JoinRedact.mark))
  }

  @Test func ordinaryTextIsKept() {
    #expect(JoinRedact.text("Can't reach that server.") == "Can't reach that server.")
  }
}
