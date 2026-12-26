import Foundation
import Testing
import TalosTestSupport

@testable import TalosDesktopCore

/// The thread sessions' permission hook may never run on a python3 inside the owner's home (a thread can edit files there). The app's own
/// python is inside the Talos home, which is inside the owner's home, and it is the one that has to run the hook on a Mac with no
/// developer tools. It is let in by being exactly the app's tree under the Talos home, in a path nobody else can write: every other
/// rule (never inside a thread's folder, a real program, not Apple's launcher) still holds for it.
@Suite("AppPythonHook")
struct AppPythonHookTests {
  /// root/home/.config/talos/app/python/bin/python3 -> python3.12 (a copy of /bin/echo: a real program), all 0700, `home` 0700.
  private func world() throws -> (home: String, appHome: String, bin: String, real: String) {
    let home = try TestTemp.real(TestTemp.base) + "/talos-pybundle-" + UUID().uuidString
    let appHome = home + "/.config/talos/app"
    let bin = appHome + "/python/bin"
    let fm = FileManager.default
    try fm.createDirectory(atPath: bin, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    for d in [home, home + "/.config", home + "/.config/talos", appHome, appHome + "/python", bin] { chmod(d, 0o700) }
    try fm.copyItem(atPath: "/bin/echo", toPath: bin + "/python3.12")
    chmod(bin + "/python3.12", 0o700)
    try fm.createSymbolicLink(atPath: bin + "/python3", withDestinationPath: "python3.12")
    return (home, appHome, bin, bin + "/python3.12")
  }

  @Test func theAppsOwnPythonInsideTheHomeRunsTheHookWhenTheRulesNameTheTalosHome() throws {
    let w = try world()
    defer { try? FileManager.default.removeItem(atPath: w.home) }
    let without = WorkerHook.PythonRules(folders: [], home: w.home, developer: [], appHome: nil)
    #expect(WorkerHook.findPython3(path: w.bin + ":/usr/bin", rules: without) == nil, "inside the owner's home: refused, as before")
    let with = WorkerHook.PythonRules(folders: [], home: w.home, developer: [], appHome: w.appHome)
    #expect(WorkerHook.findPython3(path: w.bin + ":/usr/bin", rules: with) == w.real, "the real file, not the python3 link")
  }

  /// The launch PATH has the wrapper's folder first. The hook must still run on the real interpreter, not be left with none.
  @Test func theHookPassesOverTheWrapperAndTakesTheInterpreterBehindIt() throws {
    let w = try world()
    defer { try? FileManager.default.removeItem(atPath: w.home) }
    let agentBin = w.appHome + "/python/agent-bin"
    try FileManager.default.createDirectory(atPath: agentBin, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    try Data("#!/bin/sh\n".utf8).write(to: URL(fileURLWithPath: agentBin + "/python3"))
    chmod(agentBin + "/python3", 0o700)
    let env = BundledPython.apply(to: ["PATH": "/usr/bin"], python: w.real)
    #expect(env["PATH"] == agentBin + ":" + w.bin + ":/usr/bin")
    let rules = WorkerHook.PythonRules(folders: [], home: w.home, developer: [], appHome: w.appHome)
    #expect(WorkerHook.findPython3(path: env["PATH"], rules: rules) == w.real)
    #expect(WorkerHook.findPython3(path: agentBin, rules: rules) == nil, "the script itself is never the hook's interpreter")
  }

  @Test func aPythonNextToItButNotInTheAppsTreeIsStillRefused() throws {
    let w = try world()
    defer { try? FileManager.default.removeItem(atPath: w.home) }
    let other = w.appHome + "/other/bin"
    try FileManager.default.createDirectory(atPath: other, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    try FileManager.default.copyItem(atPath: "/bin/echo", toPath: other + "/python3")
    chmod(other + "/python3", 0o700)
    let rules = WorkerHook.PythonRules(folders: [], home: w.home, developer: [], appHome: w.appHome)
    #expect(WorkerHook.findPython3(path: other, rules: rules) == nil)
  }

  @Test func theAppsPythonIsRefusedWhenAnyFolderOnTheWayCanBeWrittenByOthers() throws {
    let w = try world()
    defer { try? FileManager.default.removeItem(atPath: w.home) }
    let rules = WorkerHook.PythonRules(folders: [], home: w.home, developer: [], appHome: w.appHome)
    chmod(w.appHome, 0o775)
    #expect(WorkerHook.findPython3(path: w.bin, rules: rules) == nil, "a group-writable parent could swap the interpreter")
    chmod(w.appHome, 0o700)
    #expect(WorkerHook.findPython3(path: w.bin, rules: rules) == w.real)
  }

  @Test func aThreadFolderStillWallsItOffAndTheOwnersPathNeverOverridesTheWall() throws {
    let w = try world()
    defer { try? FileManager.default.removeItem(atPath: w.home) }
    // a thread works in the Talos home (a pointed-at folder): the python in it is the thread's own, never the hook's
    let rules = WorkerHook.PythonRules(folders: [w.appHome], home: w.home, developer: [], appHome: w.appHome)
    #expect(WorkerHook.findPython3(path: w.bin, rules: rules) == nil)
    #expect(WorkerHook.findPython3(path: w.bin, fenced: [w.home], rules: .init(folders: [], home: nil, developer: [], appHome: w.appHome)) == nil)
  }
}
