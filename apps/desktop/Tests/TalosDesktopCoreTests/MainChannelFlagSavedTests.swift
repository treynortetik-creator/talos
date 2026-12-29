import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("The Talos channel beside the owner's own, and in every command shown")
struct MainChannelFlagSavedTests {
  let flag = "--dangerously-load-development-channels"
  let ours = "server:talos-app"

  @Test func aFlagAfterTheDashesIsThePromptAndOursIsStillAdded() {
    let out = MainChannelFlag.ensured(["--model", "opus", "--", flag, "server:other"])
    #expect(out == ["--model", "opus", flag, ours, "--", flag, "server:other"])
  }

  @Test func aThreadSessionNeverGetsItEvenWhenMainHasIt() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    let spec = try WorkerSpec.build(fenceInputs(t, flag: nil, mainArgs: [flag, ours, "--dangerously-skip-permissions"]))
    #expect(!spec.args.contains(flag) && !spec.args.contains(ours), "\(spec.args)")
    #expect(throws: WorkerSpec.BuildError.self) {
      var bad = spec
      bad.args.append(contentsOf: [flag, ours])
      try bad.validate()
    }
  }
}
