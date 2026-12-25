import Foundation
import TalosDesktopCore
import TalosSupervisor

/// Only this app reads a dropped folder: macOS gives the right to it to this app and to what it starts, not to the bridge (launchd starts
/// it), whose first look would make macOS ask about "bun". So for a while after a drop the app looks for the bridge's question
/// (`folder-drop-request.json`) and answers it by running the bridge's own code as its child (`talos-app folder-drop`): the rules of what
/// is copied are in one place. Where a folder is comes from this memory, never from the file.
final class FolderDropHelper: @unchecked Sendable {
  static let shared = FolderDropHelper()
  /// As long as the bridge may still ask about a drop: the count comes at once, the yes within an hour (folder-drop.ts).
  private static let keepSeconds: TimeInterval = 70 * 60

  private struct Drop {
    var home: String
    var path: String
    var fileId: String
    var at: TimeInterval
  }

  /// Everything below is touched on this queue only; the child runs elsewhere.
  private let queue = DispatchQueue(label: "talos.folder-drop")
  private var drops: [String: Drop] = [:]
  private var timer: DispatchSourceTimer?

  func remember(home: String, drop: String, path: String, fileId: String, configPath: String) {
    queue.async {
      self.drops[drop] = Drop(home: home, path: path, fileId: fileId, at: ProcessInfo.processInfo.systemUptime)
      guard self.timer == nil else { return }
      let t = DispatchSource.makeTimerSource(queue: self.queue)
      t.schedule(deadline: .now() + 0.3, repeating: 0.3)
      t.setEventHandler { [weak self] in self?.look(configPath: configPath) }
      self.timer = t
      t.resume()
    }
  }

  private func look(configPath: String) {
    let now = ProcessInfo.processInfo.systemUptime
    drops = drops.filter { now - $0.value.at < Self.keepSeconds }
    if drops.isEmpty {
      timer?.cancel()
      timer = nil
      return
    }
    for home in Set(drops.values.map(\.home)) {
      let file = home + "/folder-drop-request.json"
      var st = stat()
      guard lstat(file, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG, st.st_size <= 8192,
        let data = FileManager.default.contents(atPath: file)
      else { continue }
      let known = drops.filter { $0.value.home == home }.mapValues { (path: $0.path, fileId: $0.fileId) }
      // taken before it is answered: a question still there tells the bridge that nobody reads it
      guard unlink(file) == 0, let q = DroppedFolder.question(data, known: known) else { continue }
      guard let input = q.input else {
        DroppedFolder.refuse(home: home, id: q.id, why: "unknown_drop")
        continue
      }
      // two seconds past the child's own deadline, so that it can still write that it was too slow
      let seconds = min(max(q.untilMs / 1000 - Date().timeIntervalSince1970, 1) + 2, 600)
      DispatchQueue.global(qos: .userInitiated).async {
        let (ok, timedOut) = Self.run(home: home, configPath: configPath, input: input, timeout: seconds)
        if !ok { DroppedFolder.refuse(home: home, id: q.id, why: timedOut ? "slow" : nil) }
      }
    }
  }

  /// The app's own `talos-app` (OwnerCli: never a program a session could have changed). Ended, with what it started, at the time limit.
  private static func run(home: String, configPath: String, input: Data, timeout: Double) -> (ok: Bool, timedOut: Bool) {
    let config = (try? ConfigFile.load(configPath)) ?? DesktopConfig.defaults
    let (found, login) = TalosAppCLI.ownerInputs(config: config)
    var inputs = found
    inputs.talosHome = home
    let resolved = OwnerCli.resolve(inputs)
    guard case .found(let cli) = resolved else {
      if case .refused(let why) = resolved { PlainFailure.log("folder drop", why) }
      return (false, false)
    }
    var env = cli.env
    // a Claude folder of the owner's own stays a refused place, as it is for the bridge
    // in Main's order: desktop.json, the login shell, this app's own (all that is left when the shell can't be read, as for Main)
    env["CLAUDE_CONFIG_DIR"] =
      config.env["CLAUDE_CONFIG_DIR"] ?? login?["CLAUDE_CONFIG_DIR"] ?? ProcessInfo.processInfo.environment["CLAUDE_CONFIG_DIR"]
    let r = ProcessRunner.run(cli.command + ["folder-drop"], env: env, cwd: home, timeout: timeout, killGroup: true, input: input)
    // what the child wrote is the only word of the real cause (a refusal ends with status 0 too)
    let said = String(decoding: r.stderr, as: UTF8.self)
    if !said.isEmpty || r.status != 0 || r.timedOut {
      PlainFailure.log("folder drop", "status \(r.status)\(r.timedOut ? ", timed out" : ""): \(said)")
    }
    return (r.status == 0 && !r.timedOut, r.timedOut)
  }
}
