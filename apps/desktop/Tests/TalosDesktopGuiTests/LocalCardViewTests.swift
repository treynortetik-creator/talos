import AppKit
import Testing
import TalosDesktopCore

@testable import TalosDesktop

@MainActor @Test
func approvalShowsTheWholeCommandEvenWithoutWordBreaks() throws {
  let command = "/tmp/" + String(repeating: "x", count: 9000)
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
}
