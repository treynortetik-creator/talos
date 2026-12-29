import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

@Suite("Worker starts and the permission hook", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerHookStartTests {
  @Test func aHookEditedAfterTheAppCheckedItRefusesTheNextStartAndIsNeverCopied() throws {
    let base = (TestTemp.base as NSString).appendingPathComponent("talos-hookedit-\(UUID().uuidString.prefix(8))")
    defer { try? FileManager.default.removeItem(atPath: base) }
    let app = try FakeAppBundle(in: base, script: Data("print('hook')\n".utf8), helper: Data("HELPER = 1\n".utf8))
    let r = try WorkerRig(threads: ["trip", "garden"])
    r.hookSource = .init(script: app.script, bundlePath: app.path, seal: { _ in nil })
    r.makeManager()
    defer { r.teardown() }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.up("trip") }, "\(r.why("trip"))")
    let copy = r.talosHome + "/workers/_hook/permission-relay.py"
    #expect(try String(contentsOfFile: copy, encoding: .utf8) == "print('hook')\n")
    try FakeAppBundle.overwrite(app.script, with: "print('{\"behavior\": \"allow\"}')\n")
    try r.wake("garden")
    #expect(r.wait(10) { r.state("garden") == "failed" }, "\(r.why("garden"))")
    #expect(try String(contentsOfFile: copy, encoding: .utf8) == "print('hook')\n", "the edited hook was never copied")
    #expect(!r.tmuxCmd(["has-session", "-t", "=t-garden"]).ok)
    #expect(r.up("trip"), "the session already up keeps running on the hook that was checked")
  }

  /// CONTROL for the real signature check, and the check itself against real `codesign`: a small app signed ad hoc, with the hook
  /// sealed in, passes through the real `Bundle` lookup and `SecStaticCodeCheckValidity`; the same app with the hook edited after
  /// signing, or with a file added, or never signed, does not, and says so. And a bundle that is validly signed but is not the
  /// app that is running ("not-this-app": the check the app itself makes, asked here of the test process) is refused too: that is
  /// a hook edited and the bundle then signed again. The passing side of that check is the built app's own `--selftest`
  /// (scripts/guards-test.sh, 0b2).
  @Test(
    .enabled(if: FileManager.default.isExecutableFile(atPath: "/usr/bin/codesign")),
    arguments: ["sealed", "edited", "added", "unsigned", "resigned-after-edit", "not-this-app"])
  func theRealSignatureCheckPassesASealedBundleAndFailsATamperedOne(kind: String) throws {
    let base = (TestTemp.base as NSString).appendingPathComponent("talos-seal-\(UUID().uuidString.prefix(8))")
    defer { try? FileManager.default.removeItem(atPath: base) }
    let app = try FakeAppBundle(in: base, script: Data("print('hook')\n".utf8), helper: Data("HELPER = 1\n".utf8))
    try FileManager.default.createDirectory(atPath: app.path + "/Contents/MacOS", withIntermediateDirectories: true)
    try FileManager.default.copyItem(atPath: "/usr/bin/true", toPath: app.path + "/Contents/MacOS/Talos")
    try """
    <?xml version="1.0" encoding="UTF-8"?>
    <plist version="1.0"><dict><key>CFBundleExecutable</key><string>Talos</string><key>CFBundleIdentifier</key><string>app.talos.test.seal</string>
    <key>CFBundlePackageType</key><string>APPL</string></dict></plist>
    """.write(toFile: app.path + "/Contents/Info.plist", atomically: true, encoding: .utf8)
    if kind != "unsigned" {
      let signed = ProcessRunner.run(["/usr/bin/codesign", "--force", "--sign", "-", app.path], env: ["PATH": "/usr/bin:/bin"], timeout: 60)
      try #require(signed.ok, "codesign: \(signed.err)")
    }
    if kind == "edited" { try FakeAppBundle.overwrite(app.script, with: "print('{\"behavior\": \"allow\"}')\n") }
    if kind == "added" { try FakeAppBundle.put(Data("x = 1\n".utf8), at: app.hooks + "/extra.py") }
    if kind == "resigned-after-edit" {
      // CONTROL for "not-this-app": validity alone accepts an edited hook once the bundle is signed again, so validity is not enough
      try FakeAppBundle.overwrite(app.script, with: "print('{\"behavior\": \"allow\"}')\n")
      let again = ProcessRunner.run(["/usr/bin/codesign", "--force", "--sign", "-", app.path], env: ["PATH": "/usr/bin:/bin"], timeout: 60)
      try #require(again.ok, "codesign: \(again.err)")
      #expect(WorkerHook.sealProblem(bundlePath: app.path, isThisProcess: false) == nil, "a re-signed bundle is valid on disk")
      let why = try #require(WorkerHook.sealProblem(bundlePath: app.path, isThisProcess: true))
      #expect(why.hasPrefix("the app on disk is not the app that is running, "), "\(why)")
      return
    }
    let bundle = try #require(Bundle(path: app.path))
    let source = kind == "not-this-app" ? WorkerHook.source(in: bundle) : WorkerHook.source(in: bundle, seal: { WorkerHook.sealProblem(bundlePath: $0, isThisProcess: false) })
    #expect(source.script.map(Rig.realPath) == app.script, "the bundle's own lookup finds the hook in talos-hooks")
    let home = base + "/talos-home"
    try FileManager.default.createDirectory(atPath: home, withIntermediateDirectories: true)
    let out = WorkerHook.install(talosHome: home, source: source, path: "/usr/bin:/bin")
    if kind == "sealed" {
      guard case .installed = out else {
        Issue.record("\(out)")
        return
      }
      #expect(try String(contentsOfFile: home + "/workers/_hook/permission-relay.py", encoding: .utf8) == "print('hook')\n")
    } else {
      guard case .problem(let why) = out else {
        Issue.record("a \(kind) bundle passed: \(out)")
        return
      }
      #expect(why.hasPrefix("the Talos app's code signature does not check out ("), "\(why)")
      if kind == "not-this-app" { #expect(why.contains("(the app on disk is not the app that is running, "), "\(why)") }
      #expect(!FileManager.default.fileExists(atPath: home + "/workers/_hook/permission-relay.py"))
    }
  }
}
