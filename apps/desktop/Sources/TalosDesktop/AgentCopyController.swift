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
  /// The threads' own project folders; nil until they were looked at, or when that did not work (then none is offered).
  @Published private(set) var projects: AgentCopy.Projects?
  @Published private(set) var looking = false
  /// The tick as the person set it last; nil: never.
  @Published private var chosenProjects = UserDefaults.standard.object(forKey: AgentCopyController.projectsKey) as? Bool
  private static let projectsKey = "agentCopy.projects"
  private var lookedAt: Date?
  /// The tick went off by itself once the size was known: nothing was copied yet.
  @Published private(set) var tooLarge = false

  var takesProjects: Bool {
    get { projects.map { !$0.names.isEmpty && (chosenProjects ?? $0.suggested) } ?? false }
    set {
      chosenProjects = newValue
      tooLarge = false
      UserDefaults.standard.set(newValue, forKey: Self.projectsKey)
    }
  }

  /// The tick, pressed. Set, the folders macOS asks about are read now.
  func takeProjects(_ on: Bool, config: DesktopConfig) {
    takesProjects = on
    if on { askThenLook(config: config) {} }
  }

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

  /// Which project folders there are and how large: when the card comes on screen, at most every five minutes. It writes nothing.
  func lookForProjects(config: DesktopConfig) {
    let again = projects?.refused.isEmpty == false  // the person may have changed that in System Settings
    guard !busy, !looking, again || lookedAt.map({ Date().timeIntervalSince($0) > 300 }) ?? true else { return }
    looking = true
    Task {
      await look(config: config)
      looking = false
    }
  }

  /// Opens each folder macOS asks about, one after the other: this app does it, so the question names Talos, and what it starts may read
  /// them after a Yes. Then all are counted. `then` runs unless their size took the tick away.
  private func askThenLook(config: DesktopConfig, then: @escaping () -> Void) {
    guard !busy, !looking else { return }
    guard let before = projects else { return then() }
    let paths = takesProjects ? before.unread : []
    if paths.isEmpty, before.refused.isEmpty { return then() }
    looking = true
    Task {
      let asked = await Task.detached { PrivacyPlaces.ask(paths) }.value
      PrivacyPlaces.remember(asked)
      await look(config: config)
      projects = projects ?? before
      looking = false
      tooLarge = chosenProjects == nil && before.suggested && projects.map { !$0.names.isEmpty && !$0.suggested } ?? false
      if !tooLarge { then() }
    }
  }

  private func look(config: DesktopConfig) async {
    let prepared = await Task.detached { Self.prepare(config) }.value
    var found: AgentCopy.Projects?
    if let (process, out) = Self.launch(prepared, ["--look", "--app", "--asked=" + PrivacyPlaces.asked.joined(separator: ",")]) {
      // the script stops counting by itself; a folder that does not answer must not hold the card
      let pid = process.processIdentifier
      let limit = DispatchWorkItem { if process.isRunning { kill(pid, SIGKILL) } }
      DispatchQueue.global().asyncAfter(deadline: .now() + 40, execute: limit)
      for await text in Self.lines(out) { found = AgentCopy.projects(text) ?? found }
      limit.cancel()
    }
    projects = found
    lookedAt = Date()
  }

  func chooseDrive(config: DesktopConfig) { askThenLook(config: config) { self.pickDrive(config: config) } }

  private func pickDrive(config: DesktopConfig) {
    guard !busy else { return }
    tooLarge = false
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
  func again(config: DesktopConfig) { askThenLook(config: config) { self.useAgain(config: config) } }

  private func useAgain(config: DesktopConfig) {
    guard !busy else { return }
    tooLarge = false
    guard let url = chosen ?? last.map({ URL(fileURLWithPath: $0.path) }) else { return pickDrive(config: config) }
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
    env["TALOS_COPY_VERSION"] = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String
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
    guard let (process, out) = Self.launch(prepared, [url.path, "--app"] + (takesProjects ? ["--projects"] : [])) else {
      state = .failed(.noTools)
      return
    }
    child = process
    defer { child = nil }
    var result: AgentCopy.Line?
    var stopped = false
    for await text in Self.lines(out) {
      if text.contains("\"failed\": \"stopped\"") { stopped = true }
      guard let line = AgentCopy.line(text) else { continue }
      switch line {
      case .done, .failed: result = line
      case .copied, .checking: progress(line)
      }
    }
    process.waitUntilExit()
    switch result {
    case .done(let at, let leftOut, let broken, let projects) where process.terminationStatus == 0:
      let done = AgentCopy.Last(at: at ?? Date(), drive: Self.name(url), path: url.path, leftOut: leftOut, broken: broken, projects: projects)
      last = done
      UserDefaults.standard.set(try? JSONEncoder().encode(done), forKey: Self.lastKey)
      state = .idle
    case .failed(let why) where !stopped:
      state = .failed(why)
    default:
      state = stopped || state == .stopping ? .stopped : .failed(.other)
    }
  }

  /// The script with `arguments`, and where its answers come out. nil: it could not be started.
  private static func launch(_ prepared: Prepared, _ arguments: [String]) -> (Process, FileHandle)? {
    guard let python = prepared.python, let script = prepared.script else { return nil }
    let process = Process()
    let (code, out) = (Pipe(), Pipe())
    process.executableURL = URL(fileURLWithPath: python)
    process.arguments = ["-I", "-B", "-"] + arguments  // "-": the script comes in by its input, so no file is read again
    process.environment = prepared.env
    process.currentDirectoryURL = URL(fileURLWithPath: "/")
    process.standardInput = code
    process.standardOutput = out
    process.standardError = FileHandle.nullDevice  // it names files: never into a log
    guard (try? process.run()) != nil else { return nil }
    // off the main thread: a pipe holds less than the script. A python that ended early must not end Talos with it (SIGPIPE)
    let input = code.fileHandleForWriting
    _ = fcntl(input.fileDescriptor, F_SETNOSIGPIPE, 1)
    DispatchQueue.global().async {
      try? input.write(contentsOf: script)
      try? input.close()
    }
    return (process, out.fileHandleForReading)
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

/// The folders of the home folder that macOS asks about, once each, before a program may read what is inside. It says neither beforehand
/// whether it will ask nor afterward that it did, so Talos keeps which ones it asked for.
enum PrivacyPlaces {
  private static let key = "privacyPlaces.asked"
  static var asked: [String] { UserDefaults.standard.stringArray(forKey: key) ?? [] }
  static func remember(_ places: [String]) { UserDefaults.standard.set(Set(asked + places).sorted(), forKey: key) }

  /// Opens each folder, so macOS asks in this app's name, and waits for the answer: never on the main thread. The places asked for.
  static func ask(_ paths: [String]) -> [String] {
    _ = refused(paths)
    return paths.compactMap { AgentCopy.askedPlace($0, home: home) }
  }

  /// Those of `paths` that macOS keeps this app out of. One that is not there is not refused.
  static func refused(_ paths: [String]) -> [String] {
    paths.filter { path in
      errno = 0
      guard let d = opendir(path) else { return errno == EPERM }
      defer { closedir(d) }
      errno = 0
      return readdir(d) == nil && errno == EPERM
    }
  }
  private static var home: String { URL(fileURLWithPath: NSHomeDirectory()).resolvingSymlinksInPath().path }
}
