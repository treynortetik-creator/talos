import Testing
@testable import TalosDesktopCore

/// #1806: the helper's own record is read by the app to decide on a restart; a sandboxed agent must not be able to forge it.
@Suite("OS sandbox: the helper record")
struct OsSandboxHelperRecordTests {
  @Test func theHelperRecordIsWriteDenied() {
    #expect(OsSandbox.denyWriteNames.contains("run/talos-helper-record.json"))
  }
}
