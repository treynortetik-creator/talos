import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

@Suite("Launch file")
struct LaunchFileTests {
  private func tempDir() throws -> String {
    let d = (TestTemp.base as NSString).appendingPathComponent("talos-lf-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true)
    return d
  }

  @Test func aProgramNamedLikeAnOptionOrANulIsRefused() {
    #expect(throws: LaunchFile.Failure.self) { try LaunchFile.script(argv: ["-x"], env: [:]) }
    #expect(throws: LaunchFile.Failure.self) { try LaunchFile.script(argv: [""], env: [:]) }
    #expect(throws: LaunchFile.Failure.self) { try LaunchFile.script(argv: ["/bin/true", "a\0b"], env: [:]) }
    #expect(throws: LaunchFile.Failure.self) { try LaunchFile.script(argv: ["/bin/true"], env: ["A": "a\0b"]) }
  }

  @Test func theTmuxServerGetsOnlyThePlainBasics() {
    let env = ["PATH": "/bin", "HOME": "/home/alex", "LC_ALL": "C", "TERM": "xterm", "SECRET_TOKEN": "x", "TERM_PROGRAM": "y"]
    #expect(LaunchFile.serverBasics(env) == ["PATH": "/bin", "HOME": "/home/alex", "LC_ALL": "C", "TERM": "xterm"])
  }

  @Test func theFileIsNewAndPrivateInAPrivateFolder() throws {
    let root = try tempDir()
    defer { try? FileManager.default.removeItem(atPath: root) }
    let dir = root + "/launch"
    let path = dir + "/one.sh"
    try LaunchFile.create(at: path, script: "echo one\n")
    var st = stat()
    #expect(stat(path, &st) == 0 && st.st_mode & 0o777 == 0o600)
    #expect(stat(dir, &st) == 0 && st.st_mode & 0o777 == 0o700)
    // never over an existing file (O_EXCL), and the one there is left as it was
    #expect(throws: LaunchFile.Failure.self) { try LaunchFile.create(at: path, script: "echo two\n") }
    #expect((try? String(contentsOfFile: path, encoding: .utf8)) == "echo one\n")
    // a folder someone made wider is narrowed back
    chmod(dir, 0o755)
    try LaunchFile.create(at: dir + "/two.sh", script: "x\n")
    #expect(stat(dir, &st) == 0 && st.st_mode & 0o777 == 0o700)
  }

  @Test func aFolderThatIsASymlinkIsRefused() throws {
    let root = try tempDir()
    defer { try? FileManager.default.removeItem(atPath: root) }
    try FileManager.default.createDirectory(atPath: root + "/elsewhere", withIntermediateDirectories: true)
    symlink(root + "/elsewhere", root + "/launch")
    #expect(throws: LaunchFile.Failure.self) { try LaunchFile.create(at: root + "/launch/x.sh", script: "x\n") }
    #expect((try? FileManager.default.contentsOfDirectory(atPath: root + "/elsewhere")) == [])
  }

  /// Run for real with `env -i /bin/sh`: the program gets exactly its argv and the exported env, and the file is gone.
  @Test func runByTheShellTheAgentGetsItsArgvAndEnvExactly() throws {
    let root = try tempDir()
    defer { try? FileManager.default.removeItem(atPath: root) }
    let out = root + "/out"
    let prog = root + "/p $x 'q' `b`"
    try "#!/bin/sh\n{ printf '%s\\n' \"$0\" \"$@\"; /usr/bin/env; } > '\(out)'\n"
      .write(toFile: prog, atomically: true, encoding: .utf8)
    chmod(prog, 0o755)
    let path = root + "/launch/run.sh"
    let env = ["PATH": "/usr/bin:/bin", "V": "a'b $c `d`\ne"]
    try LaunchFile.create(at: path, script: LaunchFile.script(argv: [prog, "x y", "$HOME"], env: env))
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/bin/env")
    p.arguments = Array(LaunchFile.tmuxArgv(path).dropFirst())
    try p.run()
    p.waitUntilExit()
    let got = (try? String(contentsOfFile: out, encoding: .utf8)) ?? ""
    #expect(got.hasPrefix("\(prog)\nx y\n$HOME\n"), "\(got)")
    #expect(got.contains("V=a'b $c `d`\ne\n"))
    #expect(got.contains("TERM=xterm-256color\n"))
    #expect(!got.contains("HOME="), "env -i: nothing but what the file exports")
    #expect(!FileManager.default.fileExists(atPath: path))
  }
}
