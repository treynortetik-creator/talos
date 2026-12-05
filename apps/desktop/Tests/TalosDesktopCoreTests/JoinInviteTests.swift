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
      #expect(p.arguments() == ["join", "--link", Self.link, "--json"], Comment(rawValue: f))
    }
  }

  @Test func theLinkIsRebuiltNotPassedAsPasted() throws {
    let p = try #require(plan("\u{201C}Relay.Example.COM:443/Join/#c=" + Self.code + "\u{201D}."))
    #expect(p.arguments() == ["join", "--link", Self.link, "--json"])
  }

  @Test func aBareHostAndACodeUseHostAndCode() throws {
    for f in ["relay.example.com " + Self.code, "\u{201C}relay.example.com\u{201D}\n" + Self.code + ".", "https://relay.example.com:8443 " + Self.code] {
      let p = try #require(plan(f), Comment(rawValue: f))
      #expect(p.arguments().count == 4 && p.arguments()[1].hasPrefix("--host="), Comment(rawValue: f))
      #expect(p.arguments().contains("--code=" + Self.code))
    }
    let p = try #require(plan("relay.example.com:8443 " + Self.code))
    #expect(p.host == "relay.example.com:8443")
    #expect(p.arguments() == ["join", "--host=relay.example.com:8443", "--code=" + Self.code, "--json"])
  }

  /// About 1 code in 64 starts with "-". As a separate word the command reads it as an option and refuses it, every time.
  @Test func aCodeThatStartsWithADashIsPassedInTheSameWordAsItsOption() throws {
    let code = "-" + String(Self.code.dropFirst())
    let p = try #require(plan("relay.example.com " + code))
    #expect(p.arguments() == ["join", "--host=relay.example.com", "--code=" + code, "--json"])
    #expect(!p.arguments().contains(code), "the code is never a word of its own")
  }

  @Test func replaceIsAddedOnlyWhenAsked() throws {
    let p = try #require(plan(Self.link))
    #expect(!p.arguments().contains("--replace"))
    #expect(p.arguments(replace: true) == ["join", "--link", Self.link, "--replace", "--json"])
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
