import Foundation
import Testing
import TalosDesktopCore

@MainActor
@Suite struct MicrophoneSleepTests {
  @MainActor final class Page {
    let sleep = MicrophoneSleep(), center = NotificationCenter()
    var open = false, answers = true
    var closed = 0, replaced = 0

    init() {
      sleep.isOpen = { self.open }
      sleep.close = { done in
        self.closed += 1
        if !self.answers { return }
        self.open = false
        done()
      }
      sleep.replace = { self.replaced += 1 }
      sleep.wait = {}
      sleep.watch(center, sleeps: [.init("display"), .init("mac")], wakes: [.init("awake")])
    }

    func post(_ name: String) { center.post(name: .init(name), object: nil) }
  }

  /// Also with nothing open: a question still on the screen is ended by the same call.
  @Test(arguments: ["display", "mac"]) func sleepClosesTheMicrophone(_ name: String) {
    let page = Page()
    page.post(name)
    #expect(page.closed == 1)
    page.open = true
    page.post(name)
    #expect(page.closed == 2 && !page.open)
  }

  @Test(arguments: [true, false]) func aPageThatDoesNotAnswerIsReplaced(answers: Bool) async {
    let page = Page()
    (page.open, page.answers) = (true, answers)
    page.post("display")
    for _ in 0..<20 { await Task.yield() }
    #expect(page.replaced == (answers ? 0 : 1))
  }

  @Test func afterSleepOnlyANewQuestionAskedAwakeOpensTheMicrophone() {
    let page = Page()
    let opens = { () -> Bool in
      page.open = true
      page.sleep.changed()
      return page.open
    }
    #expect(opens())
    page.post("display")
    page.sleep.asked()  // asked in the dark
    #expect(!opens())
    page.post("awake")
    #expect(!opens(), "the answer to a question from before")
    page.sleep.asked()
    #expect(opens())
  }

  @Test func theDisplayIsHeldOnceAndOnlyWhileTheMicrophoneIsActive() {
    var held = 0
    let display = DisplayHold { held += 1; return { held -= 1 } }
    for (active, holds) in [(true, 1), (true, 1), (false, 0), (false, 0), (true, 1)] {
      display.microphone(active: active)
      #expect(held == holds)
    }
    display.pageGone()  // the window closed, the view replaced or its process ended
    #expect(held == 0)
    display.isActive = { true }  // the window is shown again, the page still listening
    display.look()
    display.look()
    #expect(held == 1)
  }
}
