import Foundation
import Testing

@testable import TalosDesktopCore

/// The Join a server screen: what each press runs, what each answer shows.
@Suite("Join a server: the screen")
struct JoinScreenTests {
  static let code = JoinInviteTests.code
  static let link = JoinInviteTests.link

  func entered(_ text: String = JoinScreenTests.link) -> JoinScreen {
    var s = JoinScreen()
    s.apply(.edit(text))
    return s
  }

  func joining() -> JoinScreen {
    var s = entered()
    s.apply(.join)
    return s
  }

  @Test func joinedShowsTheHostSetsTheAddressAndForgetsTheCode() {
    var s = joining()
    let fx = s.apply(.outcome(.joined(host: "relay.example.com", fp: "x")))
    #expect(fx == [.relayChanged])
    #expect(s.phase == .joined(host: "relay.example.com"))
    #expect(s.text == "")  // no code left on the finished screen
    #expect(!s.busy)
  }

  @Test func switchingServersAsksFirstAndOnlyAYesAddsReplace() {
    var s = joining()
    let why = "This Mac is already connected to a.example.com. Switching it to relay.example.com disconnects it from there."
    #expect(s.apply(.outcome(.needsReplace(currentHost: "a.example.com", why: why))) == [])
    #expect(s.phase == .askReplace(why: why, currentHost: "a.example.com"))
    var no = s
    #expect(no.apply(.replaceNo) == [])
    #expect(no.phase == .entering)
    #expect(no.apply(.replaceYes) == [])  // the question is gone
    let fx = s.apply(.replaceYes)
    guard case .runJoin(_, let replace)? = fx.first else { Issue.record("effects: \(fx)"); return }
    #expect(replace)
    #expect(s.phase == .joining(host: "relay.example.com"))
  }

  @Test func replaceNeverComesWithoutTheQuestion() {
    var s = joining()
    #expect(s.apply(.replaceYes) == [])
    var e = entered()
    #expect(e.apply(.replaceYes) == [])
  }

  @Test func anUndoAnswerForAnotherServerThanTheOneAgreedToIsNotTrusted() {
    var s = JoinScreen()
    s.apply(.askUndo(to: "old.example.com", from: "new.example.com"))
    s.apply(.undoYes)
    #expect(s.apply(.undoOutcome(.joined(host: "other.example.com", fp: "x"))) == [.relayChanged])  // the file may have changed: follow it
    #expect(s.phase == .trouble(.unreadable))
  }

  @Test func aJoinAnswerForAnotherServerThanTheOneConfirmedIsNotTrusted() {
    var s = joining()
    #expect(s.apply(.outcome(.joined(host: "other.example.com", fp: "x"))) == [.relayChanged])
    #expect(s.phase == .trouble(.unreadable))
  }
}

extension JoinScreenTests {
  @Test func discardRunsOnlyFromItsQuestion() {
    var s = entered()
    #expect(s.apply(.discardYes) == [])
    var j = joining()
    #expect(j.apply(.discardYes) == [])
    #expect(j.phase == .joining(host: "relay.example.com"))
  }
}
