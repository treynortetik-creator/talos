import Testing
import TalosDesktopCore
import TalosSupervisor

@Suite("Thread session executable")
struct ThreadClaudeLookupTests {
  @Test func aNamedProgramIsTheOneUsedNeverLocalBin() {
    var config = DesktopConfig.defaults
    config.claudePath = "~/custom/claude"
    let source = WorkerManager.makeLaunchSource(
      config, loginEnv: ["PATH": "/usr/bin"], home: "/home/alex", isExecutable: { _ in true })
    #expect(source.claudePath == "/home/alex/custom/claude")
  }
}
