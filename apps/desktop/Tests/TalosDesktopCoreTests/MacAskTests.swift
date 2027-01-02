import Testing

@testable import TalosDesktopCore

@Suite("Settings: the box")
struct MacAskTests {
  static let front = MacAskRules.Window(signedIn: true, key: true, visible: true, minimised: false, sheetOrModal: false, pageSheet: false, coverUp: false)

  @Test func oneBoxInTheFrontWindowWhosePressCountsAfterAMomentAndNotAfterAMinute() {
    var rules = MacAskRules()
    func may(_ now: Double, _ w: MacAskRules.Window = Self.front, page: Bool = true) -> Bool { rules.mayOpen(w, fromPage: page, now: now) }
    #expect(may(0) && !may(1), "one at a time")
    #expect(!rules.takesPress(began: 0.4, now: 0.6) && rules.takesPress(began: 0.5, now: 0.6))
    rules.laid(now: 10)
    #expect(!rules.takesPress(began: 10.4, now: 11) && rules.takesPress(began: 10.5, now: 11), "counted again after it moved")
    #expect(rules.takesPress(began: 59, now: 59.9) && !rules.takesPress(began: 59, now: 60) && rules.isOver(now: 60))
  }

  @Test func aCancelPausesThePageAndThreeStopItForAWhileUnlessAYesCameBetween() {
    var rules = MacAskRules()
    func may(_ now: Double, _ w: MacAskRules.Window = Self.front, page: Bool = true) -> Bool { rules.mayOpen(w, fromPage: page, now: now) }
    for (n, at) in [0.0, 20, 40].enumerated() {
      #expect(may(at), "box \(n)")
      rules.answered(yes: false, now: at + 1)
      #expect(!may(at + 2), "paused")
    }
    // the third Cancel was at 41
    #expect(!may(640) && may(640, page: false), "the app's own question still may")
    rules.closed()
    #expect(may(641), "ten minutes later")
    rules.answered(yes: false, now: 642)
    // a yes starts the count again: two Cancels before it and two after it stop nothing
    for (at, yes) in [(700.0, false), (720, true), (740, false), (760, false)] {
      #expect(may(at))
      rules.answered(yes: yes, now: at + 1)
    }
    #expect(may(780))
    rules.answered(yes: false, now: 781)
    #expect(!may(800), "three again")
    rules.windowOpenedAgain()
    #expect(may(801))
  }

  @Test(arguments: [
    (\MacAskRules.Window.signedIn, false), (\.key, false), (\.visible, false), (\.minimised, true), (\.sheetOrModal, true), (\.pageSheet, true), (\.coverUp, true),
  ] as [(WritableKeyPath<MacAskRules.Window, Bool> & Sendable, Bool)])
  func noBoxComesUpOverAWindowThatIsNotReady(flag: WritableKeyPath<MacAskRules.Window, Bool> & Sendable, value: Bool) {
    var rules = MacAskRules(), window = Self.front
    window[keyPath: flag] = value
    let up = rules.mayOpen(window, now: 0)
    #expect(!up)
  }
}
