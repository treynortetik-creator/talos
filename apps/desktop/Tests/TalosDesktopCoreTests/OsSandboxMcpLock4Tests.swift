import Foundation
import Testing

@testable import TalosDesktopCore

@Suite("OS sandbox: private launcher and protected server files")
struct OsSandboxMcpLock4Tests {
  /// `makeLockedFolder` itself: a link or a file in its place and a link above it refuse (each with its own line); a loose folder is made 0700.
  @Test func makeLockedFolderRefusesALinkAFileAndALinkAboveAndRepairsALooseFolder() throws {
    let t = try SbxTree()
    defer { t.cleanup() }
    let top = t.root + "/Top"
    let dir = top + "/guards/mcp-tmp"
    try FileManager.default.createDirectory(atPath: top, withIntermediateDirectories: true)
    try OsSandboxMcp.makeLockedFolder(dir, top: top)
    var st = stat()
    #expect(stat(dir, &st) == 0 && st.st_mode & 0o777 == 0o700)
    chmod(dir, 0o777)
    try OsSandboxMcp.makeLockedFolder(dir, top: top)
    #expect(stat(dir, &st) == 0 && st.st_mode & 0o777 == 0o700, "made private again")
    try FileManager.default.removeItem(atPath: dir)
    try FileManager.default.createSymbolicLink(atPath: dir, withDestinationPath: t.root + "/Shared")
    #expect(throws: OsSandboxMcp.Failure.self) { try OsSandboxMcp.makeLockedFolder(dir, top: top) }
    try FileManager.default.removeItem(atPath: dir)
    try Data("x".utf8).write(to: URL(fileURLWithPath: dir))
    #expect(throws: OsSandboxMcp.Failure.self) { try OsSandboxMcp.makeLockedFolder(dir, top: top) }
    try FileManager.default.removeItem(atPath: dir)
    try FileManager.default.removeItem(atPath: top + "/guards")
    try FileManager.default.createSymbolicLink(atPath: top + "/guards", withDestinationPath: t.root + "/Shared")
    #expect(throws: OsSandboxMcp.Failure.self) { try OsSandboxMcp.makeLockedFolder(dir, top: top) }
  }

  /// The launcher, run for real: the program gets TMPDIR beside the launcher, no DEVELOPER_DIR and no SDKROOT, whatever it was started with.
  @Test func theLauncherPinsTmpdirAndUnsetsTheDeveloperVariablesWhateverItWasStartedWith() throws {
    let t = try SbxTree()
    defer { t.cleanup() }
    let path = try t.file("TalosHome/guards/mcp-launch.sh", OsSandboxMcpHarden.launcherText)
    chmod(path, 0o700)
    let p = Process()
    // run by sh with the path as given, so `$0` is the path the launcher finds its folder from (a started file's URL would be spelled by the system)
    p.executableURL = URL(fileURLWithPath: "/bin/sh")
    p.arguments = [path, "/", "--", "/bin/sh", "-c", "echo \"[$DEVELOPER_DIR][$SDKROOT][$TMPDIR][$(pwd)]\""]
    // a headersHelper inherits its PATH as it is: a `dirname` planted there must not choose TMPDIR
    let planted = try t.file("Planted/dirname", "#!/bin/sh\necho /planted\n")
    chmod(planted, 0o755)
    p.environment = ["PATH": "\(t.root)/Planted:/usr/bin:/bin", "DEVELOPER_DIR": "/x", "SDKROOT": "/y", "TMPDIR": "/tmp/theirs"]
    let out = Pipe()
    p.standardOutput = out
    p.standardError = FileHandle.nullDevice
    try p.run()
    let data = out.fileHandleForReading.readDataToEndOfFile()
    p.waitUntilExit()
    #expect(p.terminationStatus == 0)
    #expect(String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines) == "[][][\(t.root)/TalosHome/guards/mcp-tmp][/]")
  }

  /// A thread's session may not edit those files either, with the switch on or off: a thread's settings carry them.
  @Test func aThreadSessionIsDeniedEditOfTheFilesMainStartsWithMcpConfig() throws {
    var i = WorkerSpec.Inputs(
      threadId: "trip", claudePath: "/usr/local/bin/claude", baseEnv: ["PATH": "/usr/bin:/bin", "HOME": "/home/alex"], talosHome: "/home/alex/.talos", agentDir: "/home/alex/agent",
      permissionHook: testHook, model: "inherit", effort: nil, permissionFlag: "--dangerously-skip-permissions", sessionId: "6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41", resume: false,
      nonce: "n0nce-0123456789abcdef", preamble: "x")
    i.cwd = "/home/alex/trip"
    let bypass = "--dangerously-skip-permissions"
    for args in [[bypass, "--mcp-config", "/home/alex/mine.json", "/home/alex/b.json", "--x"], [bypass, "--mcp-config=/home/alex/mine.json", "/home/alex/b.json"]] {
      i.mainArgs = args
      let deny = (SettingsJSON.object(Data(try WorkerSpec.build(i).settingsJSON.utf8))?["permissions"] as? [String: Any])?["deny"] as? [String] ?? []
      #expect(deny.contains("Edit(//home/alex/mine.json)"), "\(args)")
    }
    i.mainArgs = [bypass, "--x"]
    let none = (SettingsJSON.object(Data(try WorkerSpec.build(i).settingsJSON.utf8))?["permissions"] as? [String: Any])?["deny"] as? [String] ?? []
    #expect(!none.contains("Edit(//home/alex/mine.json)"))
  }
}
