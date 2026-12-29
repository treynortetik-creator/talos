import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("ComposeRules")
struct ComposeRulesTests {
  let known = ["general", "inbox", "work"]

  @Test func aGoodMessageIsTrimmedAndKeepsItsInnerText() throws {
    let r = ComposeRules.check(text: "  line one\n\nline two \n", threadId: "work", known: known)
    #expect(try r.get().text == "line one\n\nline two")
    #expect(try r.get().thread == "work")
  }

  @Test func limitsAndUnknownThreads() {
    #expect(ComposeRules.check(text: String(repeating: "a", count: 32_001), threadId: "general", known: known) == .failure(.tooLong))
    #expect(ComposeRules.check(text: String(repeating: "a", count: 32_000), threadId: "general", known: known) != .failure(.tooLong))
    #expect(ComposeRules.check(text: "hi", threadId: "nope", known: known) == .failure(.unknownThread))
    #expect(ComposeRules.check(text: "hi", threadId: nil, known: known) == .failure(.unknownThread))
    #expect(ComposeRules.check(text: "hi", threadId: "All", known: ["All"]) == .failure(.unknownThread))
  }
}

@Suite("Quick compose after a send")
struct BoxAfterSendTests {
  // (box when the answer comes back, message that went out, box kept; nil = the box empties)
  @Test(arguments: [
    ("It is a new note", "I", "It is a new note"),  // starts with the sent word: a different note
    ("see:\n    indented next line", "see:", "    indented next line"),  // the indent stays
    ("see:\r\n\r\nnext", "see:", "next"),
    ("a  \nb", "a", "b"),  // trailing space before the line break
    ("hello  ", "hello", nil),
  ] as [(String, String, String?)])
  func onlyWhatWasSentLeavesTheBox(box: String, sent: String, kept: String?) {
    #expect(ComposeRules.boxAfterSend(box: box, sent: sent) == kept)
  }
}
