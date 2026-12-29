import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// The computer-use permission dialog on MAIN's pane: after its normal start (the warning's Enter, the notice), the fake draws the REAL
/// 2.1.322 dialog and logs every key it gets (`main-computer-use.sh`). The supervisor presses Escape and nothing else, once, says so in its
/// log and tells the phone in one fixed line, and Main is needs-you only while it is up. Real private tmux server; the fake `talos-app`.
@Suite("Computer-use dialog on Main", .serialized, .enabled(if: Rig.hasTmux))
struct MainComputerUseTests {
  @Test func mainGetsEscapeOnlyAndTheOwnerOneLine() throws {
    let keys = KeyLog()
    defer { keys.remove() }
    let r = try Rig(.tmux, scenario: "main-computer-use.sh", env: ["FAKE_DLG_KEYLOG": keys.path])
    defer { r.teardown() }
    r.start()
    #expect(r.wait(20) { isRunning(r.phase()) }, "\(r.phase()) audit: \(r.audit)")
    FileManager.default.createFile(atPath: r.stateDir + "/cu", contents: nil)
    #expect(r.wait(15) { keys.keys == ["ESC"] }, "keys: \(keys.keys) audit: \(r.audit)")
    #expect(r.wait(5) { r.audit.contains("dialog_dismissed kind=computer_use_permissions") }, "audit: \(r.audit)")
    #expect(r.wait(10) { r.posts.contains { $0.contains(ComputerUseDismiss.ownerLine) } }, "posts: \(r.posts)")
    #expect(r.wait(10) { !r.screenContains(DialogMatcher.Strings.computerUseTitle) })
    #expect(r.wait(10) { r.sup.status.needsYou == nil }, "\(String(describing: r.sup.status.needsYou))")
    Thread.sleep(forTimeInterval: 1)  // timing-ok: a negative window, nothing may come in it
    #expect(keys.keys == ["ESC"], "no Enter, no arrow, no second Escape: \(keys.keys)")
    #expect(r.posts.filter { $0.contains(ComputerUseDismiss.ownerLine) }.count == 1)
    #expect(isRunning(r.phase()), "Main was not stopped for it: \(r.phase())")
  }
}
