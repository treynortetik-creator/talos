import AppKit
import Foundation
import TalosDesktopCore
import TalosSupervisor
import UniformTypeIdentifiers

/// Runs what "I have a copy of my agent" needs: the script that reads a copy and puts it in place, the question to the server whether
/// this Mac may take over, and the list of connected devices. One child at a time; Back, a closed window and Quit end it.
@MainActor
final class AgentRestoreRunner {
  private var child: Process?
  private var run = 0
  private var quit: NSObjectProtocol?

  nonisolated init() {}

  static func choose() -> URL? {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = false
    panel.canChooseFiles = true
    panel.allowsMultipleSelection = false
    if let tar = UTType(filenameExtension: "tar") { panel.allowedContentTypes = [tar] }
    panel.directoryURL = URL(fileURLWithPath: "/Volumes")
    panel.prompt = AgentRestore.panelButton
    panel.message = AgentRestore.panelMessage
    return panel.runModal() == .OK ? panel.url : nil
  }

  /// The script ends by itself and cleans up on SIGINT; while it moves things into place it finishes that first.
  func stop() {
    run += 1
    if let child, child.isRunning { child.interrupt() }
    child = nil
  }

  // MARK: the copy

  private nonisolated static func source(_ name: String) -> WorkerHook.BundleSource {
    WorkerHook.BundleSource(
      script: Bundle.main.url(forResource: name, withExtension: "py")?.path, bundlePath: Bundle.main.bundlePath,
      seal: { WorkerHook.sealProblem(bundlePath: $0, isThisProcess: true) })
  }
  private nonisolated static let pack = source("pack-folders")
  private nonisolated static let unpack = source("unpack-folders")

  private nonisolated static func prepare() -> (python: String, program: Data)? {
    guard case .ok(let p) = pack.verified(outside: []), case .ok(let u) = unpack.verified(outside: []) else { return nil }
    let home = NSHomeDirectory()
    let talos = SupervisorController.talosHome(cfg: .defaults, env: ProcessInfo.processInfo.environment)
    let path = [BundledPython.current.map { ($0 as NSString).deletingLastPathComponent }, "/usr/bin"].compactMap(\.self).joined(separator: ":")
    guard let python = WorkerHook.findPython3(path: path, rules: .init(home: home, appHome: talos)) else { return nil }
    return (python, AgentRestore.program(pack: p.script, unpack: u.script))
  }

  /// `check`, `bring`, `bring-aside` or `bring-aside-projects`. Every line of the script goes to `on`, the last is `.good`, `.done` or `.failed`; nothing after `stop`.
  /// `without`: the places macOS keeps Talos out of; the projects that go there stay in the copy.
  func copy(_ what: String, _ file: URL, without: [String] = [], on: @escaping (AgentRestore.Line) -> Void) {
    stop()
    let mine = run
    Task {
      let ready = await Task.detached { Self.prepare() }.value
      guard mine == run else { return }
      guard let ready else { return on(.failed(.noTools)) }
      let code = Pipe()
      let env = ["HOME": NSHomeDirectory(), "PATH": "/usr/bin:/bin", "TALOS_COPY_VERSION": SupervisorController.appVersion]
      let args = ["-I", "-B", "-", what, file.path, AutoSetup.cloneFolder(home: NSHomeDirectory()), "--without=" + without.joined(separator: ",").lowercased()]
      guard let lines = start([ready.python] + args, env: env, input: code) else { return on(.failed(.noTools)) }
      // off the main thread: a pipe holds less than the script. A python that ended early must not end Talos with it (SIGPIPE)
      let input = code.fileHandleForWriting
      _ = fcntl(input.fileDescriptor, F_SETNOSIGPIPE, 1)
      DispatchQueue.global().async {
        try? input.write(contentsOf: ready.program)
        try? input.close()
      }
      var ended = false
      for await text in lines {
        guard let line = AgentRestore.line(text) else { continue }
        if case .progress = line {} else { ended = true }
        if mine == run { on(line) }
      }
      if !ended, mine == run { on(.failed(.other)) }
    }
  }

  private func stopAtQuit() {
    guard quit == nil else { return }
    quit = NotificationCenter.default.addObserver(forName: NSApplication.willTerminateNotification, object: nil, queue: .main) { [weak self] _ in
      MainActor.assumeIsolated { self?.stop() }
    }
  }

  private func start(_ argv: [String], env: [String: String], input: Any) -> AsyncStream<String>? {
    stopAtQuit()
    let process = Process()
    let out = Pipe()
    process.executableURL = URL(fileURLWithPath: argv[0])
    process.arguments = Array(argv.dropFirst())
    process.environment = env
    process.currentDirectoryURL = URL(fileURLWithPath: "/")
    process.standardInput = input
    process.standardOutput = out
    process.standardError = FileHandle.nullDevice  // it can name files: never into a log
    guard (try? process.run()) != nil else { return nil }
    child = process
    return AgentCopyController.lines(out.fileHandleForReading)
  }

  // MARK: the server

  /// `talos-app join --ask`: `shown` gets the page and the four words, `ended` how it came out.
  func ask(server: String, config: DesktopConfig, shown: @escaping (URL, [String]) -> Void, ended: @escaping (JoinOutcome) -> Void) {
    stop()
    let mine = run
    Task {
      let cli = await Task.detached { TalosAppCLI.resolve(config: config) }.value
      guard mine == run else { return }
      guard let cli, let lines = start(
        cli.command + ["join", "--ask", "--host", AgentRestore.host(server), "--json"], env: ClaudeEnvScrub.scrub(cli.env), input: FileHandle.nullDevice)
      else { return ended(.cannotRun) }
      let process = child
      var last = ""
      for await text in lines {
        if let a = AgentRestore.ask(text, server: server) {
          if mine == run { shown(a.page, a.words) }
        } else {
          last = text
        }
      }
      await Task.detached { process?.waitUntilExit() }.value
      if mine == run { ended(JoinOutcome.parse(status: process?.terminationStatus ?? 1, timedOut: false, stdout: last)) }
    }
  }

  // MARK: the devices

  static func devices(config: DesktopConfig) async -> [AgentRestore.Device]? {
    await Task.detached {
      guard let r = TalosAppCLI.resolve(config: config), let out = TalosAppCLI.run(r, ["devices", "--json"]), out.status == 0 else { return nil }
      return AgentRestore.devices(out.text)
    }.value
  }

  static func remove(_ id: String, config: DesktopConfig) async -> Bool {
    await Task.detached {
      guard let r = TalosAppCLI.resolve(config: config) else { return false }
      return TalosAppCLI.run(r, ["devices", "revoke", id])?.status == 0
    }.value
  }
}
