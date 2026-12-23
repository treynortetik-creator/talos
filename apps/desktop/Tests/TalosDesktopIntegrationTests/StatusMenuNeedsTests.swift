import TalosDesktopCore
import TalosSupervisor
import Testing

/// What the supervisor says it needs, as the menu reads it (the app's own terminal runtime). No process, no file.
@Suite("Menu: what the supervisor needs")
struct StatusMenuNeedsTests {
  static func facts(_ n: Supervisor.NeedsYou) -> StatusMenuModel.Facts {
    var f = StatusMenuModel.Facts()
    f.add(needsYou: n)
    return f
  }

  @Test func aServerItCannotReachIsNotAQuestionAtThisMac() {
    let f = Self.facts(.relayUnreachable(1006))
    #expect(f.serverUnreachable && !f.needsYouHere)
    #expect(StatusMenuModel.status(f).line == "Talos can't reach its server")
  }

  @Test func aBridgeThatIsNotUpIsSomethingToLookAt() {
    let f = Self.facts(.bridgeNotLive(nil))
    #expect(f.needsALook && !f.needsYouHere)
  }

  @Test func aDialogIsAQuestionAtThisMac() {
    #expect(Self.facts(.confirmColdStart).needsYouHere)
  }
}
