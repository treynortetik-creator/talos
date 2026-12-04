import Testing

@testable import TalosDesktopCore

/// While a card shows, Talos's own notice (for example "you changed where your agent runs: quit and reopen") still shows beside it.
@Suite("The menu shows the card and the notice together")
struct StatusMenuNoticeTests {
  @Test func aCardAndANoticeBothShowCardFirst() {
    let lines = StatusMenuModel.noticeLines(card: "Your agent hasn't been started.", liveNotice: "You changed where your agent runs. Quit and reopen Talos.")
    #expect(lines == ["Your agent hasn't been started.", "You changed where your agent runs. Quit and reopen Talos."])
  }

  @Test func eitherAloneShowsAloneAndNothingShowsNothing() {
    #expect(StatusMenuModel.noticeLines(card: "Reason", liveNotice: "") == ["Reason"])
    #expect(StatusMenuModel.noticeLines(card: nil, liveNotice: "Notice") == ["Notice"])
    #expect(StatusMenuModel.noticeLines(card: nil, liveNotice: "").isEmpty)
  }

  @Test func theSameWordsAreNotShownTwice() {
    #expect(StatusMenuModel.noticeLines(card: "Same.", liveNotice: "Same.") == ["Same."])
  }
}
