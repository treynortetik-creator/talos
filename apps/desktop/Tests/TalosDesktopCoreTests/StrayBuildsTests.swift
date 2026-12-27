import Testing

@testable import TalosDesktopCore

/// #2115: which processes Talos may stop to free memory. Only a member of a dead session's own record, by pid and exact start time, that
/// runs a build or test inside a Talos folder. Everything here is made up; nothing is looked up or signalled.
struct StrayBuildsTests {
  static let root = "/home/alex/talos/wt/a"
  static func row(_ pid: Int32, start: Int64 = 500, pgid: Int32 = 100, sid: Int32 = 90) -> ProcRow {
    ProcRow(pid: pid, ppid: 1, pgid: pgid, sid: sid, startUs: start)
  }
  static let record = GroupSnapshot(
    nonce: "n", pane_pid: 90,
    groups: [.init(pgid: 100, sid: 90, leader_start_us: 500, members: [.init(pid: 100, start_us: 500), .init(pid: 101, start_us: 500)])])
  static let vitest = StrayBuilds.Proc(argv: ["node", "/x/node_modules/.bin/vitest", "run"], cwd: root + "/apps/web")

  static func targets(_ rows: [ProcRow], _ look: [Int32: StrayBuilds.Proc], roots: [String] = [root], selfPid: Int32 = 7) -> [Int32] {
    StrayBuilds.targets(snapshot: record, rows: rows, roots: roots, selfPid: selfPid, selfPgid: 7, look: { look[$0] }).map(\.pid)
  }

  @Test func onlyTheRecordedProcessItselfIsNamed() {
    #expect(Self.targets([Self.row(101)], [101: Self.vitest]) == [101])
    for other in [Self.row(101, start: 501), Self.row(101, pgid: 333), Self.row(101, sid: 333)] {
      #expect(Self.targets([other], [101: Self.vitest]) == [], "a reused pid, another group or another session: \(other)")
    }
  }

  @Test func aLiveSessionAWrongFolderAnotherProgramOrOurselvesAreLeftAlone() {
    #expect(Self.targets([Self.row(90, pgid: 90), Self.row(101)], [101: Self.vitest]) == [], "the pane is still there")
    #expect(Self.targets([Self.row(101)], [101: .init(argv: Self.vitest.argv, cwd: "/home/alex/talos/wt/ab")]) == [])
    #expect(Self.targets([Self.row(101)], [101: .init(argv: Self.vitest.argv, cwd: nil)]) == [])
    #expect(Self.targets([Self.row(101)], [101: Self.vitest], roots: []) == [])
    #expect(Self.targets([Self.row(101)], [101: .init(argv: ["node", "server.js"], cwd: Self.root)]) == [])
    #expect(Self.targets([Self.row(101)], [101: Self.vitest], selfPid: 101) == [])
    #expect(Self.targets([Self.row(101)], [:]) == [], "a process that cannot be read")
  }

  @Test func onlyBuildsAndTestsCount() {
    for argv in [
      ["vitest"], ["node", "--max-old-space-size=4096", "/x/vitest.mjs"], ["node (vitest 1)"], ["bun", "test"], ["bun", "run", "vitest"],
      ["/usr/bin/swift", "build"], ["swift", "test"], ["/x/swift-build", "--package-path", "a"], ["swift-test"],
    ] { #expect(StrayBuilds.isBuildOrTest(argv), "\(argv)") }
    for argv in [
      [], ["vim", "vitest"], ["tail", "-f", "/x/vitest"], ["node", "server.js", "vitest"], ["bun", "run", "dev"], ["swift", "run"],
      ["zsh", "-c", "bun test"], ["claude"],
    ] { #expect(!StrayBuilds.isBuildOrTest(argv), "\(argv)") }
  }
}
