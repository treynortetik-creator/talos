import Darwin
import Foundation

/// #2115: before the app installs an update, Talos frees the memory it holds itself. The rules and the words; `AutoUpdater` decides when.
public enum UpdateMemory {
  /// Free memory, in percent, an update installs at without stopping anything.
  public static let floor = 20
  /// How long one attempt waits for memory before it is put off.
  public static let waitLimit: Double = 10 * 60
  /// Held this long since the first attempt that memory held back, the update goes in anyway at night, while no agent works; twice this
  /// long, at any hour, by the usual rules.
  public static let holdLimit: Double = 24 * 3600

  /// The kernel's own "memory free" percentage (what `memory_pressure` prints); nil when it cannot be read.
  public static func freePercent() -> Int? {
    var level: Int32 = -1
    var size = MemoryLayout<Int32>.size
    guard sysctlbyname("kern.memorystatus_level", &level, &size, nil, 0) == 0, (0...100).contains(level) else { return nil }
    return Int(level)
  }

  public static let anywayLine = "Memory has been short for over a day, so Talos installs the update now."
  public static let waitingWhy = "Talos is freeing up memory on this Mac before it updates."
  public static let laterWhy = "This Mac is low on memory, so Talos will try the update again later."
  public static func waitingLine(_ version: String) -> String {
    "The update to Talos \(UpdateRestartLine.oneLine(version)) is waiting until this Mac has more free memory. Talos keeps trying by itself."
  }
  public static func goesOnLine(_ version: String) -> String {
    "This Mac has enough free memory again, so the update to Talos \(UpdateRestartLine.oneLine(version)) goes on now."
  }
}

/// #2115: test and build processes a thread session started and left behind. Proof that Talos started one is the record the supervisor
/// already keeps while a session lives (`CutTurnGroups`, `cut-groups.json`): the groups led by the session's descendants, each member by
/// pid AND exact start time, which a reused pid never has. A name or a folder alone never qualifies.
public enum StrayBuilds {
  public struct Proc: Equatable, Sendable {
    public var argv: [String]
    public var cwd: String?
    public init(argv: [String], cwd: String?) {
      self.argv = argv
      self.cwd = cwd
    }
  }

  /// A vitest run, `bun test`, or a Swift build or test.
  public static func isBuildOrTest(_ argv: [String]) -> Bool {
    guard let first = argv.first else { return false }
    let program = (first as NSString).lastPathComponent
    let rest = argv.dropFirst()
    switch program {
    case "vitest", "swift-build", "swift-test": return true
    case "swift": return rest.first == "build" || rest.first == "test"
    case "node", "bun":
      if program == "bun", rest.first == "test" { return true }
      // the script it runs: the first argument that is not a switch (and after `bun run` or `bun x`)
      var words = rest.drop { $0.hasPrefix("-") }
      if program == "bun", words.first == "run" || words.first == "x" { words = words.dropFirst() }
      guard let script = words.first else { return false }
      return ["vitest", "vitest.mjs"].contains((script as NSString).lastPathComponent)
    default: return program.hasPrefix("node (vitest")
    }
  }

  /// The members of a dead session's record that are still those processes, run a build or test, and work inside one of `roots`
  /// (canonical paths). `snapshot.pane_pid` still in the table: the session may be alive, so nothing is named.
  public static func targets(
    snapshot: GroupSnapshot, rows: [ProcRow], roots: [String], selfPid: Int32, selfPgid: Int32, look: (Int32) -> Proc?
  ) -> [CutTurnGroups.Plan.One] {
    guard !roots.isEmpty, !rows.contains(where: { $0.pid == snapshot.pane_pid }) else { return [] }
    var out: [CutTurnGroups.Plan.One] = []
    for g in snapshot.groups where g.pgid > 1 && g.pgid != selfPgid {
      for m in g.members where m.pid > 1 && m.pid != selfPid {
        guard rows.contains(where: { $0.pid == m.pid && $0.startUs == m.start_us && $0.pgid == g.pgid && $0.sid == g.sid }),
          let p = look(m.pid), isBuildOrTest(p.argv), let cwd = p.cwd,
          roots.contains(where: { cwd == $0 || cwd.hasPrefix($0 + "/") })
        else { continue }
        out.append(.init(pid: m.pid, startUs: m.start_us))
      }
    }
    return out
  }
}
