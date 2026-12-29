import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// The key guard (`KeyGuard`) through the real senders, on real panes (a private tmux server, never `-L talos`, and the app-owned pty), where
/// the guard is the only thing between the key and the screen: every other check the sender makes says yes.
@Suite("The key guard on real panes", .serialized)
struct KeyGuardIntegrationTests {
  /// Main's auto-accept: the warning's words sit in the scrollback above a frame rule, and the live select below it reads like the warning's
  /// options. `classify` on the whole pane names the warning and `AutoConfirmGuard` allows the Enter; the guard reads the live region alone,
  /// refuses, and the owner is asked (the cold start's Needs-you), with no key sent.
  @Test(arguments: bothHosts)
  func mainsAutoAcceptPressesNothingWhenOnlyTheScrollbackNamesTheWarning(kind: HostKind) throws {
    let r = try Rig(kind, scenario: "dev-dialog-scrollback.sh")
    defer { r.teardown() }
    r.start()
    let cap: Double = kind == .tmux ? 30 : 10
    #expect(r.wait(cap) { r.screenContains("Pick how this session pays") })
    if case .devChannels = DialogMatcher.classify(r.host.visibleRows() ?? []) {} else { Issue.record("control: the whole pane reads as the warning") }
    r.expectHeldAtNeedsYou()
  }
}
