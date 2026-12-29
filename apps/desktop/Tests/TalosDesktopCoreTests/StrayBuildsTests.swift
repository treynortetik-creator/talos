import Testing

@testable import TalosDesktopCore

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

  @Test func aLiveSessionAWrongFolderAnotherProgramOrOurselvesAreLeftAlone() {
    #expect(Self.targets([Self.row(90, pgid: 90), Self.row(101)], [101: Self.vitest]) == [], "the pane is still there")
    #expect(Self.targets([Self.row(101)], [101: .init(argv: Self.vitest.argv, cwd: "/home/alex/talos/wt/ab")]) == [])
    #expect(Self.targets([Self.row(101)], [101: .init(argv: Self.vitest.argv, cwd: nil)]) == [])
    #expect(Self.targets([Self.row(101)], [101: Self.vitest], roots: []) == [])
    #expect(Self.targets([Self.row(101)], [101: .init(argv: ["node", "server.js"], cwd: Self.root)]) == [])
    #expect(Self.targets([Self.row(101)], [101: Self.vitest], selfPid: 101) == [])
    #expect(Self.targets([Self.row(101)], [:]) == [], "a process that cannot be read")
  }
}
