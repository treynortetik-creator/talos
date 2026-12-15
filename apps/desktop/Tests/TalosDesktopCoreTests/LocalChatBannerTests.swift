import Testing

@testable import TalosDesktopCore

/// The strip on top of the on-this-Mac chat: it says what this window is and offers the way to the full app.
@Suite("LocalChatBanner")
struct LocalChatBannerTests {
  @Test func shownWhenThereIsNoServer() {
    #expect(LocalChatBanner.isShown(relayConfigured: false))
  }

  @Test func hiddenOnceAServerIsConfigured() {
    #expect(!LocalChatBanner.isShown(relayConfigured: true))
  }

  @Test func pressingTheButtonAsksForTheJoinSheetOnce() {
    var asked: [LocalChatBanner.Ask] = []
    LocalChatBanner.press(open: { asked.append($0) })
    #expect(asked == [.joinSheet])
  }

  @Test func theWordsAreShortAndPlain() {
    #expect(LocalChatBanner.buttonTitle == "Get the full app")
    #expect(LocalChatBanner.message.contains("on this Mac"))
    #expect(LocalChatBanner.message.contains("join a server"))
    for text in [LocalChatBanner.message, LocalChatBanner.buttonTitle, LocalChatBanner.unavailable] {
      #expect(MacWords.forbiddenWords(in: text).isEmpty, Comment(rawValue: text))
      for jargon in ["WebWindow", "SDK", "socket"] { #expect(!text.localizedCaseInsensitiveContains(jargon)) }
    }
  }

  @Test func theWordsGuardCoversTheStrip() {
    for text in [LocalChatBanner.message, LocalChatBanner.buttonTitle, LocalChatBanner.unavailable] {
      #expect(MacWords.outsideAdvanced.contains(text))
    }
  }
}
