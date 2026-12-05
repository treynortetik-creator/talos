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

  @Test func theConfirmLineNamesTheHostBeforeAnythingRuns() {
    #expect(JoinScreen().fieldLine == nil)
    #expect(!JoinScreen().canJoin)
    let s = entered()
    #expect(s.fieldLine == "Join relay.example.com?")
    #expect(s.canJoin)
    #expect(entered("hello there").fieldLine == JoinCopy.notALink)
    #expect(!entered("hello there").canJoin)
    #expect(entered("relay.example.com").fieldLine == JoinCopy.noCode)
    #expect(!entered("relay.example.com").canJoin)
  }

  @Test func joinRunsTheCommandOnceAndOnlyForAnInvite() {
    var bad = entered("hello there")
    #expect(bad.apply(.join) == [])
    #expect(bad.phase == .entering)
    var s = entered()
    let fx = s.apply(.join)
    guard case .runJoin(let p, let replace)? = fx.first, fx.count == 1 else { Issue.record("effects: \(fx)"); return }
    #expect(!replace)
    #expect(p.host == "relay.example.com")
    #expect(s.phase == .joining(host: "relay.example.com"))
    #expect(s.busy)
    #expect(s.apply(.join) == [])  // a second press while it runs does nothing
    #expect(s.apply(.edit("x")) == [])
    #expect(s.text == Self.link)
  }

  @Test func joinedShowsTheHostSetsTheAddressAndForgetsTheCode() {
    var s = joining()
    let fx = s.apply(.outcome(.joined(host: "relay.example.com", fp: "x")))
    #expect(fx == [.relayChanged])
    #expect(s.phase == .joined(host: "relay.example.com"))
    #expect(s.text == "")  // no code left on the finished screen
    #expect(!s.busy)
  }

  @Test func aRefusalShowsItsSentenceAndTryAgainKeepsWhatWasTyped() {
    var s = joining()
    let why = "This invite was already used. If that was this Mac and it was reset, ask the person who sent it to reset the server."
    #expect(s.apply(.outcome(.refused(why: why))) == [])  // nothing is changed on the app's side
    #expect(s.phase == .refused(why: why))
    #expect(s.text == Self.link)
    #expect(s.apply(.tryAgain) == [])
    #expect(s.phase == .entering)
    #expect(s.canJoin)
  }

  @Test func troubleIsOneSentenceAndChangesNothing() {
    for (o, t) in [(JoinOutcome.timedOut, JoinScreen.Trouble.timedOut), (.unreadable, .unreadable), (.cannotRun, .cannotRun)] {
      var s = joining()
      #expect(s.apply(.outcome(o)) == [])
      #expect(s.phase == .trouble(t))
      #expect(!JoinCopy.trouble(t).isEmpty)
      s.apply(.tryAgain)
      #expect(s.phase == .entering)
    }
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

  @Test func anAnswerThatIsNotWaitedForChangesNothing() {
    var s = entered()
    #expect(s.apply(.outcome(.joined(host: "relay.example.com", fp: "x"))) == [])
    #expect(s.phase == .entering)
  }

  @Test func anUnfinishedChangeRunsTheRepairAndShowsWhichServerSheIsOn() {
    var s = joining()
    #expect(s.apply(.outcome(.unfinished)) == [.runUndo(expecting: nil)])
    #expect(s.phase == .undoing)
    #expect(s.apply(.undoOutcome(.joined(host: "old.example.com", fp: "x"))) == [.relayChanged])
    #expect(s.phase == .undone(host: "old.example.com"))
  }

  @Test func aRepairThatCannotBeDoneTellsHerWhatToDoNotToQuitAndOpenTalos() {
    for why in [JoinCopy.nothingToUndoWhy, JoinCopy.undoFailedWhy] {
      var s = joining()
      s.apply(.outcome(.unfinished))
      #expect(s.apply(.undoOutcome(.refused(why: why))) == [])
      #expect(s.phase == .refused(why: JoinCopy.repairStuck))
      #expect(!JoinCopy.repairStuck.contains("Quit and open"))
    }
    // other refusals keep their own sentence
    var s = joining()
    s.apply(.outcome(.unfinished))
    s.apply(.undoOutcome(.refused(why: "Another join is already running. Wait a moment and try again.")))
    #expect(s.phase == .refused(why: "Another join is already running. Wait a moment and try again."))
  }

  @Test func goingBackAsksFirstNamingBothServers() {
    var s = JoinScreen()
    #expect(s.apply(.askUndo(to: "old.example.com", from: "new.example.com")) == [])  // asking runs nothing
    #expect(s.phase == .askUndo(to: "old.example.com", from: "new.example.com"))
    let line = JoinCopy.askUndo(to: "old.example.com", from: "new.example.com")
    #expect(line.contains("old.example.com") && line.contains("new.example.com") && line.contains("new invite"))
    #expect(JoinCopy.goBack(host: "old.example.com") == "Go back to old.example.com")
    var no = s
    #expect(no.apply(.undoNo) == [])
    #expect(no.phase == .entering)
    #expect(no.apply(.undoYes) == [])  // the question is gone
    #expect(s.apply(.undoYes) == [.runUndo(expecting: "old.example.com")])
    #expect(s.phase == .undoing)
    #expect(s.busy)
    #expect(s.apply(.undoOutcome(.joined(host: "old.example.com", fp: "x"))) == [.relayChanged])
    #expect(s.phase == .undone(host: "old.example.com"))
  }

  @Test func undoWithoutTheQuestionRunsNothing() {
    var s = JoinScreen()
    #expect(s.apply(.undoYes) == [])
    #expect(s.phase == .entering)
    var j = joining()
    #expect(j.apply(.askUndo(to: "old.example.com", from: nil)) == [])
    #expect(j.phase == .joining(host: "relay.example.com"))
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

  @Test func undoThatCannotBeDoneSaysWhy() {
    var s = JoinScreen()
    s.apply(.askUndo(to: "old.example.com", from: nil))
    s.apply(.undoYes)
    #expect(s.apply(.undoOutcome(.refused(why: "There is nothing to undo."))) == [])
    #expect(s.phase == .refused(why: "There is nothing to undo."))
    var t = JoinScreen()
    t.apply(.askUndo(to: "old.example.com", from: nil))
    t.apply(.undoYes)
    t.apply(.undoOutcome(.timedOut))
    #expect(t.phase == .trouble(.timedOut))
  }
}

extension JoinScreenTests {
  static let discardWhy = "A change to this Mac's server didn't finish and can't be finished on its own. Open Talos to clear it."

  func asked() -> JoinScreen {
    var s = joining()
    s.apply(.outcome(.needsDiscard(why: Self.discardWhy)))
    return s
  }

  @Test func anUnfinishedChangeThatCannotBeFinishedAsksBeforeClearing() {
    var s = joining()
    #expect(s.apply(.outcome(.needsDiscard(why: Self.discardWhy))) == [])
    #expect(s.phase == .askDiscard(why: Self.discardWhy))
    #expect(!s.busy)
    let line = JoinCopy.askDiscard(why: Self.discardWhy)
    #expect(line.hasPrefix(Self.discardWhy) && line.contains("kept, not deleted") && line.contains("current server"))
    var no = s
    #expect(no.apply(.notNow) == [])
    #expect(no.phase == .entering && no.canJoin)  // the link is still there
    #expect(no.apply(.discardYes) == [])  // the question is gone
    #expect(s.apply(.discardYes) == [.runDiscard])
    #expect(s.phase == .discarding && s.busy)
  }

  @Test func discardRunsOnlyFromItsQuestion() {
    var s = entered()
    #expect(s.apply(.discardYes) == [])
    var j = joining()
    #expect(j.apply(.discardYes) == [])
    #expect(j.phase == .joining(host: "relay.example.com"))
  }

  @Test func clearingThatWorkedRunsTheJoinAgain() {
    var s = asked()
    s.apply(.discardYes)
    let fx = s.apply(.discardOutcome(.joined(host: "old.example.com", fp: "x")))
    guard case .runJoin(let p, let replace)? = fx.first, fx.count == 1 else { Issue.record("effects: \(fx)"); return }
    #expect(!replace && p.host == "relay.example.com")  // the same invite, no --replace
    #expect(s.phase == .joining(host: "relay.example.com"))
    #expect(s.apply(.outcome(.joined(host: "relay.example.com", fp: "x"))) == [.relayChanged])
    #expect(s.phase == .joined(host: "relay.example.com"))
  }

  @Test func clearingThatWorkedRunsTheUndoAgainWhenTheUndoAskedForIt() {
    var s = JoinScreen()
    s.apply(.askUndo(to: "old.example.com", from: "new.example.com"))
    s.apply(.undoYes)
    #expect(s.apply(.undoOutcome(.needsDiscard(why: Self.discardWhy))) == [])
    #expect(s.phase == .askDiscard(why: Self.discardWhy))
    s.apply(.discardYes)
    #expect(s.apply(.discardOutcome(.joined(host: "new.example.com", fp: "x"))) == [.runUndo(expecting: "old.example.com")])
    #expect(s.phase == .undoing)
    #expect(s.apply(.undoOutcome(.joined(host: "old.example.com", fp: "x"))) == [.relayChanged])
    #expect(s.phase == .undone(host: "old.example.com"))
  }

  @Test func theClearingCanAskForTheUndoOrANewInvite() {
    let undoWhy = "This Mac's key and its server don't match. Undo the last server change."
    var u = asked()
    u.apply(.discardYes)
    #expect(u.apply(.discardOutcome(.needsUndo(why: undoWhy))) == [])
    #expect(u.phase == .needUndo(why: undoWhy))
    let rejoinWhy = "This Mac's key belongs to a.example.com but it points at b.example.com. Join again with an invite from the server you want."
    var r = asked()
    r.apply(.discardYes)
    #expect(r.apply(.discardOutcome(.needsRejoin(why: rejoinWhy))) == [])
    #expect(r.phase == .needRejoin(why: rejoinWhy))
  }

  @Test func theClearingThatSaysNoShowsItsSentence() {
    var s = asked()
    s.apply(.discardYes)
    let why = "This Mac can't reach its current server with its current key, so the unfinished change was left as it is."
    #expect(s.apply(.discardOutcome(.refused(why: why))) == [])
    #expect(s.phase == .refused(why: why))
    var t = asked()
    t.apply(.discardYes)
    t.apply(.discardOutcome(.timedOut))
    #expect(t.phase == .trouble(.timedOut))
    var g = asked()
    g.apply(.discardYes)
    g.apply(.discardOutcome(.unreadable))
    #expect(g.phase == .trouble(.unreadable))
  }

  @Test func anUndoTheCommandAsksForRunsWithoutAServerToExpect() {
    let why = "This Mac's key and its server don't match. Undo the last server change."
    var s = joining()
    #expect(s.apply(.outcome(.needsUndo(why: why))) == [])
    #expect(s.phase == .needUndo(why: why))
    var no = s
    #expect(no.apply(.notNow) == [])
    #expect(no.phase == .entering)
    #expect(s.apply(.undoNeeded) == [.runUndo(expecting: nil)])
    #expect(s.phase == .undoing)
    #expect(s.apply(.undoOutcome(.joined(host: "old.example.com", fp: "x"))) == [.relayChanged])
    #expect(s.phase == .undone(host: "old.example.com"))
    var other = joining()
    #expect(other.apply(.undoNeeded) == [])  // only from its own question
  }

  @Test func aNewInviteIsAskedForWithAnEmptyField() {
    let why = "Join again with an invite from the server you want."
    var s = joining()
    #expect(s.apply(.outcome(.needsRejoin(why: why))) == [])
    #expect(s.phase == .needRejoin(why: why))
    #expect(s.apply(.rejoin) == [])
    #expect(s.phase == .entering && s.text == "" && !s.canJoin)
    var e = entered()
    #expect(e.apply(.rejoin) == [])
    #expect(e.text == Self.link)  // only from its own question
  }

  @Test func anUnknownNeedShowsItsSentenceWithAWayOut() {
    var s = joining()
    #expect(s.apply(.outcome(.unknownNeed(why: "A newer command says no."))) == [])
    #expect(s.phase == .stuck(why: "A newer command says no."))
    #expect(!s.busy)
    #expect(s.apply(.tryAgain) == [])
    #expect(s.phase == .entering)
    var u = JoinScreen()
    u.apply(.askUndo(to: "a.example.com", from: nil))
    u.apply(.undoYes)
    u.apply(.undoOutcome(.unknownNeed(why: "Newer.")))
    #expect(u.phase == .stuck(why: "Newer."))
  }
}

@Suite("Join a server: undo offer, address and words")
struct JoinBridgeEnvTests {
  @Test func undoIsOfferedOnlyWhileAnEarlierAddressIsKept() {
    #expect(!JoinUndo.isOffered(bridgeEnv: nil))
    #expect(!JoinUndo.isOffered(bridgeEnv: "TALOS_APP_RELAY_URL=https://relay.example.com\n"))
    #expect(!JoinUndo.isOffered(bridgeEnv: "TALOS_APP_RELAY_URL=https://relay.example.com\nTALOS_APP_RELAY_URL_PREV=-\n"))
    #expect(!JoinUndo.isOffered(bridgeEnv: "TALOS_APP_RELAY_URL_PREV=\n"))
    #expect(!JoinUndo.isOffered(bridgeEnv: "TALOS_APP_RELAY_URL_PREV=\"-\"\n"))
    #expect(JoinUndo.isOffered(bridgeEnv: "TALOS_APP_RELAY_URL=https://b.example.com\nTALOS_APP_RELAY_URL_PREV=https://a.example.com\nTALOS_APP_RELAY_SWAP=abc\n"))
    #expect(JoinUndo.isOffered(bridgeEnv: "export TALOS_APP_RELAY_URL_PREV=\"https://a.example.com\"\n"))
    #expect(!JoinUndo.isOffered(bridgeEnv: "# TALOS_APP_RELAY_URL_PREV=https://a.example.com\n"))
  }

  @Test func theEarlierHostIsNamedForTheButton() {
    #expect(JoinUndo.previousHost(bridgeEnv: "TALOS_APP_RELAY_URL_PREV=https://a.example.com:8443\n") == "a.example.com:8443")
    #expect(JoinUndo.previousHost(bridgeEnv: "TALOS_APP_RELAY_URL_PREV=-\n") == nil)
    #expect(JoinUndo.previousHost(bridgeEnv: nil) == nil)
  }

  @Test func theServerThisMacIsOnIsNamedForTheQuestion() {
    #expect(JoinUndo.currentHost(bridgeEnv: "TALOS_APP_RELAY_URL=https://b.example.com:8443/\nTALOS_APP_RELAY_URL_PREV=https://a.example.com\n") == "b.example.com:8443")
    #expect(JoinUndo.currentHost(bridgeEnv: "TALOS_APP_RELAY_URL_PREV=https://a.example.com\n") == nil)
    #expect(JoinUndo.currentHost(bridgeEnv: nil) == nil)
  }
}

@Suite("Join a server: words")
struct JoinWordsTests {
  @Test func noScreenStringUsesAnEngineerWord() {
    for s in JoinCopy.all {
      #expect(OnboardingCopy.forbiddenWords(in: s).isEmpty, Comment(rawValue: "\u{201C}" + s + "\u{201D}"))
    }
  }

  @Test func theChoiceSaysWhatToPaste() {
    #expect(JoinCopy.choiceTitle == "Join a server")
    #expect(JoinCopy.choiceBody == "Paste the invite link someone sent you.")
  }
}
