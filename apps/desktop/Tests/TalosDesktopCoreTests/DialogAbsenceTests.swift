import Testing
@testable import TalosDesktopCore

/// When a held needs-you flag may go: no dialog shape on the pane for `settle` running, on a fake clock.
struct DialogAbsenceTests {
  /// Looks a second apart, as the app's are, each without a dialog: what every one of them says.
  private func looks(_ a: inout DialogAbsence, from: Int, through: Int) -> [Bool] {
    var said: [Bool] = []
    for t in from...through { said.append(a.gone(present: false, at: Double(t), settle: 5)) }
    return said
  }

  @Test func absentForLessThanTheSettleIsNotGone() {
    var a = DialogAbsence()
    let g10 = a.gone(present: false, at: 10, settle: 5)
    #expect(!g10)
    let g14_9 = a.gone(present: false, at: 14.9, settle: 5)
    #expect(!g14_9)
  }

  @Test func theShapeBackStartsOver() {
    var a = DialogAbsence()
    let g10 = a.gone(present: false, at: 10, settle: 5)
    #expect(!g10)
    let g13 = a.gone(present: true, at: 13, settle: 5)
    #expect(!g13)
    let said = looks(&a, from: 14, through: 18)
    #expect(!said.contains(true), "\(said)")
    let g18_9 = a.gone(present: false, at: 18.9, settle: 5)
    #expect(!g18_9)
    let g19 = a.gone(present: false, at: 19.1, settle: 5)
    #expect(g19)
  }

}
