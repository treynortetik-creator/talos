import AppKit
import Testing
import TalosDesktopCore

@testable import TalosDesktop

/// The question the Mac asks without a server is read whole before the yes. The view alone: no window is made.
@MainActor @Test(arguments: ["git status", "echo " + String(repeating: "word ", count: 900), "/tmp/" + String(repeating: "x", count: 9000)])
func theQuestionIsNeverWiderThanItsVisiblePartAndNothingIsMissing(_ command: String) throws {
  let json = """
    {"card":{"id":"c1","kind":"permission","title":"Allow Bash?","destination":[],"attachments":[],"body":"\(command)",
    "fields":[{"key":"summary","label":"Claude's summary","value":"Looks"}],"primary_label":"Allow","kill_label":"Deny","payload":{"tool_name":"Bash"}},"seen":{"finds":["Deletes files.",7]}}
    """
  let card = try #require(LocalCard.read(json))
  #expect(card.seen == ["Deletes files."])
  let view = LocalCardView(card: card, note: nil, maxHeight: 600, onAnswer: { _ in }, onClose: {})
  let layout = try #require(view.text.layoutManager), box = try #require(view.text.textContainer)
  layout.ensureLayout(for: box)
  let used = layout.usedRect(for: box), visible = view.scroll.contentView.bounds
  #expect(view.text.frame.width <= visible.width && used.maxX <= visible.width)
  #expect(view.text.string.contains(command) && layout.glyphRange(for: box).length == layout.numberOfGlyphs && used.maxY <= view.text.frame.height)
  #expect(view.frame.height <= 600 && (view.more != nil) == (view.text.frame.height > visible.height))
  view.text.scrollToEndOfDocument(nil)
  #expect(view.more?.stringValue != LocalCard.more, "the end was seen")
}
