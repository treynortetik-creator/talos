import AppKit
import Foundation
import TalosDesktopCore
import TalosSupervisor

/// Runs the copy the card asks for: the drive the owner picks, a look for its password, then the script that ships inside the app,
/// with its own process and no shell. One for the whole app, so closing the settings window leaves a running copy alone.
@MainActor
final class AgentCopyController: ObservableObject {
  static let shared = AgentCopyController()
  private static let lastKey = "agentCopy.last"

  @Published private(set) var state: AgentCopy.State = .idle
  @Published private(set) var last: AgentCopy.Last?

  private var chosen: URL?
  private var child: Process?
  private(set) var busy = false
  private var awake: NSObjectProtocol?

  private init() {
    last = UserDefaults.standard.data(forKey: Self.lastKey).flatMap { try? JSONDecoder().decode(AgentCopy.Last.self, from: $0) }
    // Quit: Stop, and wait a moment for the unfinished file to be removed. The script also ends by itself when the app is gone.
    NotificationCenter.default.addObserver(forName: NSApplication.willTerminateNotification, object: nil, queue: .main) { [weak self] _ in
      MainActor.assumeIsolated { self?.stopForQuit() }
    }
  }

  func chooseDrive(config: DesktopConfig) {
    guard !busy else { return }
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.allowsMultipleSelection = false
    panel.directoryURL = URL(fileURLWithPath: "/Volumes")
    panel.prompt = "Choose"
    panel.message = AgentCopy.panelMessage
    guard panel.runModal() == .OK, let url = panel.url else { return }
    use(url, config: config)
  }

  /// "Copy again" and "Try again": the same place as before, when it is still there.
  func again(config: DesktopConfig) {
    guard !busy else { return }
    guard let url = chosen ?? last.map({ URL(fileURLWithPath: $0.path) }) else { return chooseDrive(config: config) }
    guard FileManager.default.fileExists(atPath: url.path) else {
      state = .notThere(drive: chosen.map(Self.name) ?? last?.drive ?? url.lastPathComponent)
      return
    }
    use(url, config: config)
  }

  private func use(_ url: URL, config: DesktopConfig) {
    chosen = url
    let volume = { (u: URL) in (try? u.resourceValues(forKeys: [.volumeURLKey]))?.volume?.path }
    let drive = volume(url)
    let home = volume(URL(fileURLWithPath: NSHomeDirectory()))
    guard let drive, drive != home, drive != "/" else {
      chosen = nil
      state = .failed(.onThisMac)
      return
    }
    busy = true
    Task {
      // off the main thread: diskutil can take seconds on a slow drive
      let found = await Task.detached { Self.look(at: drive) }.value
      busy = false
      switch found {
      case .onThisMac:
        chosen = nil
        state = .failed(.onThisMac)
      case .drive(password: true): start(config: config)
      case .drive(let protected): state = .noPassword(drive: Self.name(url), protected: protected)
      }
    }
  }

  func cancel() {
    guard !busy else { return }
    chosen = nil
    state = .idle
  }

  func start(config: DesktopConfig) {
    guard !busy, let url = chosen else { return }
    state = .running(drive: Self.name(url), bytes: 0, started: Date(), checking: false)
    busy = true
    awake = ProcessInfo.processInfo.beginActivity(options: [.userInitiated], reason: "Talos is copying your agent to a drive")
    Task {
      await run(to: url, config: config)
      busy = false
      if let awake { ProcessInfo.processInfo.endActivity(awake) }
      awake = nil
    }
  }

  private struct Prepared: Sendable {
    var refused: AgentCopy.Failure?
    var python: String?
    /// The script's bytes as the app's signature seals them: these run, never the file again.
    var script: Data?
    var env: [String: String]
  }

  /// The script inside the app, held to the hooks' rules (`WorkerHook.BundleSource`): the running app's own, sealed, and unchanged since.
  private nonisolated static let source = WorkerHook.BundleSource(
    script: Bundle.main.url(forResource: "pack-folders", withExtension: "py")?.path, bundlePath: Bundle.main.bundlePath,
    seal: { WorkerHook.sealProblem(bundlePath: $0, isThisProcess: true) })

  /// Off the main thread: the login shell is asked (up to 5 s) for the folders the agent's files may have been moved to.
  private nonisolated static func prepare(_ config: DesktopConfig) -> Prepared {
    let home = NSHomeDirectory()
    let login = LiveSystem().loginShellEnv()
    let own = ProcessInfo.processInfo.environment
    var env = ["HOME": home, "PATH": "/usr/bin:/bin"]
    for key in ["TALOS_APP_HOME", "CLAUDE_CONFIG_DIR", "CHRONOS_NOTIFY_ENV", "CHRONOS_GMAIL_ENV"] { env[key] = config.env[key] ?? login?[key] ?? own[key] }
    // never a python3 that a session could have put there: it would be handed the messages and settings. The same rules as the
    // hooks, so the threads' folders are needed: without them nothing is run
    let talos = SupervisorController.talosHome(cfg: config, env: own.merging(login ?? [:]) { _, new in new })
    guard let read = FileManager.default.contents(atPath: talos + "/config.json"), let settings = DedicatedSettings.readable(read) else {
      return Prepared(refused: .unreadable("config.json"), env: [:])
    }
    let agent = config.expandedAgentDir(home: home)
    let folders = (Array(settings.threads.values) + Array(settings.sdkThreads.values)).map { thread in
      thread.cwd.map { URL(fileURLWithPath: $0).resolvingSymlinksInPath().path } ?? agent
    }
    let python = WorkerHook.findPython3(
      path: ([BundledPython.current.map { ($0 as NSString).deletingLastPathComponent }, login?["PATH"], "/usr/bin"].compactMap(\.self)).joined(separator: ":"),
      fenced: [agent], rules: WorkerHook.PythonRules(folders: folders, home: home, appHome: talos))
    guard case .ok(let sealed) = source.verified(outside: [agent] + folders) else { return Prepared(refused: .damaged("Talos"), env: [:]) }
    return Prepared(python: python, script: sealed.script, env: env)
  }

  private func run(to url: URL, config: DesktopConfig) async {
    let prepared = await Task.detached { Self.prepare(config) }.value
    if state == .stopping {
      state = .stopped
      return
    }
    if let refused = prepared.refused {
      state = .failed(refused)
      return
    }
    guard let python = prepared.python, let script = prepared.script else {
      state = .failed(.noTools)
      return
    }
    let process = Process()
    let (code, out) = (Pipe(), Pipe())
    process.executableURL = URL(fileURLWithPath: python)
    process.arguments = ["-I", "-B", "-", url.path, "--app"]  // "-": the script comes in by its input, so no file is read again
    process.environment = prepared.env
    process.currentDirectoryURL = URL(fileURLWithPath: "/")
    process.standardInput = code
    process.standardOutput = out
    process.standardError = FileHandle.nullDevice  // it names files: never into a log
    do { try process.run() } catch {
      state = .failed(.noTools)
      return
    }
    child = process
    defer { child = nil }
    // off the main thread: a pipe holds less than the script. A python that ended early must not end Talos with it (SIGPIPE)
    let input = code.fileHandleForWriting
    _ = fcntl(input.fileDescriptor, F_SETNOSIGPIPE, 1)
    DispatchQueue.global().async {
      try? input.write(contentsOf: script)
      try? input.close()
    }
    var result: AgentCopy.Line?
    var stopped = false
    for await text in Self.lines(out.fileHandleForReading) {
      if text.contains("\"failed\": \"stopped\"") { stopped = true }
      guard let line = AgentCopy.line(text) else { continue }
      switch line {
      case .done, .failed: result = line
      case .copied, .checking: progress(line)
      }
    }
    process.waitUntilExit()
    switch result {
    case .done(let leftOut, let broken) where process.terminationStatus == 0:
      let done = AgentCopy.Last(at: Date(), drive: Self.name(url), path: url.path, leftOut: leftOut, broken: broken)
      last = done
      UserDefaults.standard.set(try? JSONEncoder().encode(done), forKey: Self.lastKey)
      state = .idle
    case .failed(let why) where !stopped:
      state = .failed(why)
    default:
      state = stopped || state == .stopping ? .stopped : .failed(.other)
    }
  }

  /// The script's answers, a line at a time, read off the main thread until it closes its end.
  nonisolated static func lines(_ handle: FileHandle) -> AsyncStream<String> {
    AsyncStream { continuation in
      DispatchQueue.global().async {
        var rest = Data()
        while case let more = handle.availableData, !more.isEmpty {
          rest.append(more)
          while let end = rest.firstIndex(of: 0x0A) {
            continuation.yield(String(decoding: rest[rest.startIndex..<end], as: UTF8.self))
            rest.removeSubrange(rest.startIndex...end)
          }
        }
        continuation.finish()
      }
    }
  }

  func stop() {
    guard busy else { return }
    state = .stopping
    if let child, child.isRunning { child.interrupt() }  // SIGINT: the script removes its unfinished file
  }

  private func progress(_ line: AgentCopy.Line) {
    guard case .running(let drive, let bytes, let started, _) = state else { return }
    switch line {
    case .copied(let n): state = .running(drive: drive, bytes: n, started: started, checking: false)
    case .checking: state = .running(drive: drive, bytes: bytes, started: started, checking: true)
    default: break
    }
  }

  private func stopForQuit() {
    guard let child, child.isRunning else { return }
    child.interrupt()
    let end = Date().addingTimeInterval(3)
    while child.isRunning, Date() < end { usleep(50_000) }
  }

  private static func name(_ url: URL) -> String {
    (try? url.resourceValues(forKeys: [.volumeNameKey]))?.volumeName ?? url.lastPathComponent
  }

  /// What `diskutil` says of the volume. A password it could not tell of (a network folder, a disk image) is nil.
  private nonisolated static func look(at volume: String) -> AgentCopy.Volume {
    let p = Process()
    let out = Pipe()
    p.executableURL = URL(fileURLWithPath: "/usr/sbin/diskutil")
    p.arguments = ["info", "-plist", volume]
    p.standardOutput = out
    p.standardError = FileHandle.nullDevice
    guard (try? p.run()) != nil else { return .drive(password: nil) }
    // a drive that does not answer must not hold the card: after 10 s it counts as one nobody could tell of
    let pid = p.processIdentifier
    let limit = DispatchWorkItem { kill(pid, SIGKILL) }
    DispatchQueue.global().asyncAfter(deadline: .now() + 10, execute: limit)
    let data = out.fileHandleForReading.readDataToEndOfFile()
    p.waitUntilExit()
    limit.cancel()
    guard p.terminationStatus == 0,
      let o = (try? PropertyListSerialization.propertyList(from: data, format: nil)) as? [String: Any]
    else { return .drive(password: nil) }
    return AgentCopy.volume(o)
  }
}
