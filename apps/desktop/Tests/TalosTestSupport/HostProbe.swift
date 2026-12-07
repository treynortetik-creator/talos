import Foundation

/// Facts about the Mac a test run is on, found by trying them once.
public enum HostProbe {
  /// What a test says when it is skipped because the host refuses ad hoc copies of Apple's binaries.
  public static let adHocCopyRefusal =
    "this Mac refuses to run an ad hoc signed copy of an Apple binary (Apple's are arm64e: the kernel logs 'built against preview arm64e ABI', then 'Security policy would not allow process', and the copy is killed)"

  /// Whether an ad hoc signed copy of an Apple binary (/usr/bin/true, which is `x86_64 arm64e`) runs and exits 0. Some kernels refuse
  /// an ad hoc arm64e binary, and the copy then dies with SIGKILL (exit 137) the moment it starts, so every test that runs such a copy
  /// as a fake claude or tool fails with noise. Tried once per process. Only a copy killed by a signal counts as refused: a probe that
  /// cannot make or sign its copy says "runs", so the guarded tests run and fail loudly instead of hiding behind a wrong skip reason.
  public static let runsAdHocAppleCopies: Bool = {
    let fm = FileManager.default
    let dir = TestTemp.base + "talos-testtemp-\(getpid())-hostprobe-\(UInt32.random(in: 0...UInt32.max))"
    defer { try? fm.removeItem(atPath: dir) }
    let copy = dir + "/true"
    guard (try? fm.createDirectory(atPath: dir, withIntermediateDirectories: true)) != nil,
      (try? fm.copyItem(atPath: "/usr/bin/true", toPath: copy)) != nil,
      run("/usr/bin/codesign", ["-f", "-s", "-", copy]) == 0
    else { return true }
    return !killedBySignal(copy)
  }()

  private static func killedBySignal(_ tool: String) -> Bool {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: tool)
    p.standardOutput = FileHandle.nullDevice
    p.standardError = FileHandle.nullDevice
    guard (try? p.run()) != nil else { return false }
    p.waitUntilExit()
    return p.terminationReason == .uncaughtSignal
  }

  private static func run(_ tool: String, _ args: [String]) -> Int32? {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: tool)
    p.arguments = args
    p.environment = ["PATH": "/usr/bin:/bin"]
    p.standardOutput = FileHandle.nullDevice
    p.standardError = FileHandle.nullDevice
    guard (try? p.run()) != nil else { return nil }
    p.waitUntilExit()
    return p.terminationReason == .exit ? p.terminationStatus : nil
  }
}
