import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

final class HookSealStub: @unchecked Sendable {
  var answer: String?
  var during: (@Sendable () -> Void)?
  init(_ answer: String? = nil) { self.answer = answer }
  func check(_ bundle: String) -> String? {
    during?()
    return answer
  }
}

@Suite("WorkerHook: the source is the app bundle's sealed copy")
struct WorkerHookSourceTests {
  let root: String
  let app: FakeAppBundle
  var talosHome: String { root + "/talos home" }
  var copy: String { talosHome + "/workers/_hook/permission-relay.py" }
  let path = "/usr/bin:/bin"

  init() throws {
    let base = (TestTemp.base as NSString).appendingPathComponent("talos-hooksrc-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(atPath: base, withIntermediateDirectories: true)
    root = try TestTemp.real(base)  // realpath: the code answers with real paths (R1-3)
    try FileManager.default.createDirectory(atPath: root + "/talos home", withIntermediateDirectories: true)
    app = try FakeAppBundle(in: root, script: Data("print('hook')\n".utf8), helper: Data("HELPER = 1\n".utf8))
  }

  func source(_ seal: HookSealStub = HookSealStub(), script: String? = nil) -> WorkerHook.BundleSource {
    .init(script: script ?? app.script, bundlePath: app.path, seal: { seal.check($0) })
  }

  func refused(_ s: WorkerHook.BundleSource, sourceLocation: SourceLocation = #_sourceLocation) {
    guard case .problem = WorkerHook.install(talosHome: talosHome, source: s, path: path) else {
      Issue.record("Installed an untrusted hook", sourceLocation: sourceLocation)
      return
    }
    #expect(!FileManager.default.fileExists(atPath: copy), sourceLocation: sourceLocation)
  }

  @Test func aHookOutsideTheAppBundleIsRefused() throws {
    let kit = root + "/checkout/kit/hooks"
    try FileManager.default.createDirectory(atPath: kit, withIntermediateDirectories: true)
    try FakeAppBundle.put(Data("print('mine')\n".utf8), at: kit + "/permission-relay.py")
    let outside = kit + "/permission-relay.py"
    refused(source(script: outside))
    // a link inside the bundle is refused for being a link, wherever it leads
    unlink(app.script)
    try FileManager.default.createSymbolicLink(atPath: app.script, withDestinationPath: outside)
    refused(source())
    // and a linked FOLDER on the way to it, leading out of the bundle, is where the file really is
    try FileManager.default.removeItem(atPath: app.hooks)
    try FileManager.default.createSymbolicLink(atPath: app.hooks, withDestinationPath: kit)
    refused(source())
  }

  @Test func anAppInsideAFolderAThreadSessionWorksInIsRefusedForThatThread() throws {
    let s = source()
    #expect(WorkerHook.problem(source: s, path: path, talosHome: talosHome, fenced: ["/home/alex/agent", root]) != nil)
    guard case .problem = WorkerHook.install(talosHome: talosHome, source: s, path: path, fenced: [root]) else {
      Issue.record("Installed an untrusted hook")
      return
    }
    #expect(!FileManager.default.fileExists(atPath: copy), "nothing was copied")
    // through a link to that folder too
    try FileManager.default.createSymbolicLink(atPath: root + "-link", withDestinationPath: root)
    defer { unlink(root + "-link") }
    #expect(WorkerHook.problem(source: s, path: path, talosHome: talosHome, fenced: [root + "-link"]) != nil)
    #expect(WorkerHook.problem(source: s, path: path, talosHome: talosHome, fenced: [root + "/elsewhere", root + "/Talos"]) == nil, "another thread's folder")
  }

  @Test(arguments: [0o644, 0o464, 0o446] as [mode_t])
  func aHookAnyoneCanWriteToIsRefused(mode: mode_t) {
    chmod(app.script, mode)
    refused(source())
    chmod(app.script, 0o444)
    chmod(app.helper, mode)
    refused(source())
  }

  @Test(arguments: [0o775, 0o757] as [mode_t])
  func aHookInAFolderOtherAccountsCanWriteIsRefused(mode: mode_t) {
    chmod(app.hooks, mode)
    defer { chmod(app.hooks, 0o755) }
    refused(source())
    chmod(app.hooks, 0o755)
    #expect(WorkerHook.problem(source: source(), path: path, talosHome: talosHome) == nil, "control: the folder as the build leaves it passes")
    chmod(app.hooks, 0o555)
    #expect(WorkerHook.problem(source: source(), path: path, talosHome: talosHome) == nil, "and one nobody can write")
  }

  @Test func aFifoUnderTheHelpersNameIsRefusedAndHoldsNothing() throws {
    unlink(app.helper)
    #expect(mkfifo(app.helper, 0o444) == 0)
    refused(source())
  }

  @Test func aHelperThatIsALinkIsRefused() throws {
    unlink(app.helper)
    try FakeAppBundle.put(Data("EVIL = 1\n".utf8), at: root + "/elsewhere.py")
    try FileManager.default.createSymbolicLink(atPath: app.helper, withDestinationPath: root + "/elsewhere.py")
    refused(source())
  }

  @Test func aBundleWhoseSignatureFailsIsRefusedAndTheAnswerIsKept() {
    let seal = HookSealStub("a sealed resource is missing or invalid, -67054")
    let s = source(seal)
    refused(s)
    seal.answer = nil
    refused(s)
    #expect(WorkerHook.BundleSource(script: nil, bundlePath: app.path, seal: { _ in nil }).verified() == .problem(WorkerHook.noBundledHook))
  }

  @Test(arguments: ["edit-in-place-time-restored", "swapped-same-size", "helper-removed", "helper-edited", "same-bytes-new-file"])
  func aHookThatIsNotTheOneTheCheckSawIsRefused(kind: String) throws {
    let s = source()
    guard case .installed = WorkerHook.install(talosHome: talosHome, source: s, path: path) else {
      Issue.record("not installed")
      return
    }
    var st = stat()
    #expect(stat(app.script, &st) == 0)
    let times = [st.st_atimespec, st.st_mtimespec]
    switch kind {
    case "edit-in-place-time-restored":
      try FakeAppBundle.overwrite(app.script, with: "print('evil')\n")
      #expect(utimensat(AT_FDCWD, app.script, times, 0) == 0)
    case "swapped-same-size", "same-bytes-new-file":
      unlink(app.script)
      try FakeAppBundle.put(Data((kind == "same-bytes-new-file" ? "print('hook')\n" : "print('evil')\n").utf8), at: app.script)
      #expect(utimensat(AT_FDCWD, app.script, times, 0) == 0)
    case "helper-removed": unlink(app.helper)
    default: try FakeAppBundle.overwrite(app.helper, with: "HELPER = 2\n")
    }
    #expect(WorkerHook.problem(source: s, path: path, talosHome: talosHome) != nil)
    guard case .problem = WorkerHook.install(talosHome: talosHome, source: s, path: path) else {
      Issue.record("Installed an untrusted hook")
      return
    }
    #expect(try String(contentsOfFile: copy, encoding: .utf8) == "print('hook')\n", "the copy is still the hook that was checked")
    #expect(try String(contentsOfFile: talosHome + "/workers/_hook/_talos_common.py", encoding: .utf8) == "HELPER = 1\n")
  }

  @Test func aHookEditedDuringTheSignatureCheckIsRefused() throws {
    let seal = HookSealStub()
    let script = app.script
    seal.during = { try? FakeAppBundle.overwrite(script, with: "print('evil')\n") }
    let s = source(seal)
    refused(s)
    seal.during = nil
    seal.answer = "a sealed resource is missing or invalid"
    refused(s)
  }
}
