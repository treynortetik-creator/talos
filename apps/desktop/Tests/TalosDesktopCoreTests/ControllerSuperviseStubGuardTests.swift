import Foundation
import Testing

/// #1277: a GUI test that builds a `SupervisorController` and finishes setup runs `startSuperviseAgent`, which runs the REAL `talos-app
/// supervise launchd install --app`: that boots out the owner's live `com.talos.supervise` (SIGTERM) and installs a scratch plist under the
/// real label. The scratch world must therefore replace the helper's `resolve` and `run` for every suite that builds a controller, and put
/// them back. A scan of the test sources, so it holds before any GUI test is run.
@Suite("No GUI test can reach the real background helper")
struct ControllerSuperviseStubGuardTests {
  static let support = ControllerSocketGuardTests.guiTests.appendingPathComponent("Support.swift")

  @Test func theScratchWorldStubsTheHelperAndRestoresIt() throws {
    let text = try String(contentsOf: Self.support, encoding: .utf8)
    let scope = try #require(text.range(of: "struct ScratchWorld")).lowerBound
    let body = String(text[scope...].prefix(1800))
    #expect(body.contains("SuperviseAgentHost.shared.resolve"), "ScratchWorld must stub the helper's resolve (nil: talos-app is never found)")
    #expect(body.contains("SuperviseAgentHost.shared.run"), "ScratchWorld must stub the helper's run (a fake that executes nothing)")
    #expect(body.components(separatedBy: "SuperviseAgentHost.shared.resolve").count >= 3, "resolve is put back after the suite")
    #expect(body.components(separatedBy: "SuperviseAgentHost.shared.run").count >= 3, "run is put back after the suite")
  }

  /// One @Suite attribute plus its type's body, up to the next @Suite.
  static func suites(in text: String) -> [(attribute: String, body: String)] {
    let parts = text.components(separatedBy: "@Suite(").dropFirst()
    return parts.map { part in
      let head = part.range(of: "\nstruct ") ?? part.range(of: "\nfinal class ") ?? part.range(of: "\nclass ")
      // the type ends at its first closing brace in column 0: what follows (a file-level factory) is not this suite's
      let end = part.range(of: "\n}\n")?.upperBound ?? part.endIndex
      return (String(part[..<(head?.lowerBound ?? part.endIndex)]), String(part[..<end]))
    }
  }

  /// Names of the file's functions whose body builds a controller (a file-level factory such as `scratchModel`).
  static func factories(in text: String) -> [String] {
    var names: [String] = []
    var rest = text[...]
    while let r = rest.range(of: "SupervisorController(") {
      // a factory is a file-level function (column 0) whose body, up to the construction, has not closed yet
      let before = rest[..<r.lowerBound]
      let starts = ["\nprivate func ", "\nfileprivate func ", "\nfunc ", "\n@MainActor func "].compactMap { before.range(of: $0, options: .backwards) }
      if let f = starts.max(by: { $0.lowerBound < $1.lowerBound }), before[f.upperBound...].range(of: "\n}\n") == nil {
        let name = rest[f.upperBound...].prefix { $0.isLetter || $0.isNumber || $0 == "_" }
        if !name.isEmpty, !names.contains(String(name)) { names.append(String(name)) }
      }
      rest = rest[r.upperBound...]
    }
    return names
  }

  @Test func everySuiteThatBuildsAControllerCarriesTheScratchWorld() throws {
    let dir = ControllerSocketGuardTests.guiTests
    let files = try FileManager.default.contentsOfDirectory(atPath: dir.path).filter { $0.hasSuffix(".swift") }.sorted()
    var builders = 0
    for f in files where f != "Support.swift" {
      let text = try String(contentsOf: dir.appendingPathComponent(f), encoding: .utf8)
      guard text.contains("SupervisorController(") else { continue }
      let names = Self.factories(in: text)
      for suite in Self.suites(in: text) {
        let builds = suite.body.contains("SupervisorController(") || names.contains { suite.body.contains("\($0)(") }
        guard builds else { continue }
        builders += 1
        #expect(suite.attribute.contains(".scratchWorld"), "\(f): a suite that builds a SupervisorController lacks .scratchWorld: \(suite.attribute.prefix(80))")
      }
    }
    #expect(builders >= 8, "the scan found \(builders) suites: it is not reading the sources")
  }

  /// #1487: an owner's press runs the start under a pty through `ownerRun`; a scratch suite must never reach the real one.
  @Test func theScratchWorldStubsTheOwnerPtyRunnerToo() throws {
    let text = try String(contentsOf: Self.support, encoding: .utf8)
    let scope = try #require(text.range(of: "struct ScratchWorld")).lowerBound
    let body = String(text[scope...].prefix(3200))
    #expect(body.contains("SuperviseAgentHost.shared.ownerRun = { _, _, _ in"), "ScratchWorld must stub the owner's pty runner")
    #expect(body.components(separatedBy: "SuperviseAgentHost.shared.ownerRun").count >= 4, "ownerRun is put back after the suite")
  }

  /// #2428: the hold is only worth something while the app wires it: begun before the launch's install is asked, ended when it answers,
  /// and read by the updater's restarter.
  @Test func theLaunchInstallHoldsTheUpdatersKickstart() throws {
    let src = ControllerSocketGuardTests.guiTests.deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Sources/TalosDesktop")
    let host = try String(contentsOf: src.appendingPathComponent("SuperviseAgentHost.swift"), encoding: .utf8)
    #expect(host.contains("launchInstall.begin()\n    ask(config: config, home: home)"), "held from the ask on, not from when its task starts")
    #expect(host.contains("install(config: config, home: home)\n      hold.end()"), "released when the install answers")
    let wiring = try String(contentsOf: src.appendingPathComponent("AutoUpdateWiring.swift"), encoding: .utf8)
    #expect(wiring.contains("let hold = SuperviseAgentHost.shared.launchInstall"))
    #expect(wiring.contains("helper.installing = { hold.holds }"))
  }

}
