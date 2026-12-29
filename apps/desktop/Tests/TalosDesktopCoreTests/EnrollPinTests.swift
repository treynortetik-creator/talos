import Foundation
import Testing
@testable import TalosDesktopCore

/// The four words of the app's own enroll, read from the program's question and confirmable only while that question is whole.
@Suite("Enroll pin prompt")
struct EnrollPinTests {
  let relay = RelayOrigin("https://relay.example.com")
  let code = "0123456789ABCDEFGHJKMNPQRS"
  var link: String { "https://relay.example.com/enroll#\(code)\n" }
  let whole = "Pin \"Mac app\" [aardvark adroitness absurd adviser]? [y/N] "
  let t0 = Date(timeIntervalSince1970: 1_000_000)

  func ready() -> PairingSession {
    var s = PairingSession(relay: relay)
    _ = s.update(screen: link + whole, now: t0)
    return s
  }

  /// What the page calls the device that opens the link (apps/web passkeys.ts deviceName; enroll-phone-name.test.ts keeps this list true).
  static let pageNames = ["Mac app", "iPhone (Home Screen)", "iPad (Home Screen)", "Android phone", "Desktop browser"]
  /// Names a stranger's device could send, as the program prints them (no quotes, no control characters, 40 at most).
  static let hostileNames = [
    "unnamed device", "Phone", "\u{0301}", "\u{0301}x", "x\u{0301}", "x\u{0600}", "\u{1F468}\u{1F3FD}", "\u{05D0}\u{05D1}", "was withdrawn", "Answered yes", "a] [b",
    "Pin ' [y/N]", "[Zulu adroitness absurd Yucat\u{00E1}n]? [y/N]", "x [Zulu adroitness absurd Yucatan]? [y/N] y", "\\ud83d",
  ]

  @Test func aQuestionForAnotherNameIsNotOurs() {
    var s = PairingSession(relay: relay)
    _ = s.update(screen: link + "Pin \"Someone's phone\" [aardvark adroitness absurd adviser]? [y/N] ", now: t0)
    #expect(s.words(now: t0 + 10) == nil)
  }

  @Test func aPhonesQuestionKeepsEveryOtherCheck() {
    for name in Self.pageNames + Self.hostileNames {
      func read(_ after: String) -> PinPrompt { PinPrompt.read(screen: link + "Pin \"\(name)\"" + after, name: nil) }
      for part in ["", " ", " [", " [aardvark adro", " [aardvark adroitness absurd adviser]", " [aardvark adroitness absurd adviser]? [y/N"] {
        #expect(read(part) == .partial, "\(name)\(part)")
      }
      #expect(read(" [adroitness aardvark absurd adviser]? [y/N] ") == .none, "\(name)")
      #expect(read(" x [aardvark adroitness absurd adviser]? [y/N] ") == .none, "\(name)")
      let whole = " [aardvark adroitness absurd adviser]? [y/N] "
      #expect(read(whole + "y") == .answered, "\(name)")
      #expect(read(whole + "\nThis question was withdrawn (x). Nothing was pinned.") == .withdrawn, "\(name)")
      #expect(read(whole + "\nAnswered no; the device will not be pinned.") == .answered, "\(name)")
    }
  }

  @Test func confirmWaitsForTheReadDelayThenWorksExactlyOnce() {
    var s = ready()
    #expect(s.confirm(now: t0 + 0.1) == false, "the program counts an answer within 0.5 s as a no")
    #expect(s.confirm(now: t0 + 1) == true)
    #expect(s.confirm(now: t0 + 2) == false)
    #expect(s.decline() == false, "already answered: no `n` after a `y`")
    #expect(PairingSession.yesBytes == [0x79, 0x0d])
  }

  @Test func newWordsRestartTheReadDelay() {
    var s = ready()
    _ = s.update(screen: link + whole + "\nThis question was withdrawn (x). Nothing was pinned.\nPin \"Mac app\" [Zulu adroitness absurd Yucatán]? [y/N] ", now: t0 + 5)
    #expect(s.words(now: t0 + 5.1) == ["Zulu", "adroitness", "absurd", "Yucatán"])
    #expect(s.confirm(now: t0 + 5.1) == false)
    #expect(s.confirm(now: t0 + 6) == true)
  }

  @Test func aWithdrawnQuestionIsNotConfirmable() {
    var s = ready()
    _ = s.update(screen: link + whole + "\nThis question was withdrawn (another device used the code, or it timed out). Nothing was pinned.", now: t0 + 1)
    #expect(s.pin == .withdrawn)
    #expect(s.confirm(now: t0 + 2) == false)
  }

  @Test func outOfTimeIsNotConfirmable() {
    var s = ready()
    #expect(s.confirm(now: t0 + PairingSession.defaultPinWait + 1) == false)
    #expect(s.words(now: t0 + PairingSession.defaultPinWait + 1) == nil)
  }

  @Test func declineWritesNoOnlyForAWholeOpenQuestion() {
    var s = ready()
    #expect(s.decline() == true)
    #expect(s.confirm(now: t0 + 5) == false, "after They don't match nothing confirms")
    var early = PairingSession(relay: relay)
    _ = early.update(screen: link, now: t0)
    #expect(early.decline() == false)
  }

  @Test func onlyRealPgpWordsInTheirOwnPositionsAreTheOwnersQuestion() {
    for bad in ["amber falcon river stone", "adroitness aardvark absurd adviser", "aardvark adroitness absurd absurd", "AARDVARK adroitness absurd adviser"] {
      #expect(PinPrompt.read(screen: "Pin \"Mac app\" [\(bad)]? [y/N] ") == .none, "\(bad)")
    }
  }
}
