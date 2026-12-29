import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// The trust dialog through the supervisor on the no-tmux host. Talos's policy for Main's folder trust is the owner's click on the popup:
/// nothing here presses a key by itself, for the agent's own folder or for any other (the owner may be named a folder Talos did not make).
@Suite("Direct host: the trust dialog reaches the owner's popup", .serialized)
struct PtyTrustDialogPopupTests {
  /// nil is the rig's own agent folder: a later auto-trust of it would show up here.
  @Test(arguments: [String?.none, "/home/alex/\u{5F20}\u{4E09}/\u{1F680}proj"])
  func theDialogIsAPopupAndNothingIsPressedForAnyFolder(other: String?) throws {
    let keys = KeyLog()
    let folderFile = TestTemp.base + "talos-unit-\(UUID().uuidString.prefix(8))"
    let r = try Rig(.direct, scenario: "main-trust-cursor-moves.sh", env: ["FAKE_DLG_KEYLOG": keys.path, "FAKE_TRUST_DIR_FILE": folderFile])
    defer { r.teardown(); keys.remove(); unlink(folderFile) }
    let folder = other ?? r.agentDir
    try Data(folder.utf8).write(to: URL(fileURLWithPath: folderFile))
    r.start()
    #expect(r.wait(25) { r.sup.safetyPopupItem() != nil }, "audit: \(r.audit)")
    let item = try #require(r.sup.safetyPopupItem())
    #expect(item.dialog.kind == .trust)
    #expect(item.dialog.subject == folder)
    #expect(item.dialog.options == ["No, exit", "Yes, I trust this folder"])
    // The terminal's own replies to the CLI's queries land in the log as ESC and CHAR entries, and stop. Wait for them to stop, then nothing
    // at all may arrive until the owner answers.
    var last = -1
    #expect(r.wait(15) { defer { last = keys.keys.count }; return keys.keys.count == last && last > 0 && { usleep(300_000); return keys.keys.count == last }() })
    let settled = keys.keys
    #expect(!settled.contains { $0 == "ENTER" || $0 == "UP" || $0 == "DOWN" }, "\(settled)")
    Thread.sleep(forTimeInterval: 1 * waitScale)  // timing-ok: a negative window, nothing may arrive in it
    #expect(keys.keys == settled, "something was typed at the dialog by itself: \(keys.keys.dropFirst(settled.count))")
  }
}
