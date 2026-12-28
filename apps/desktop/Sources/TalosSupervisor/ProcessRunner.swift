import Foundation

/// Runs one short-lived command with an argv (never a shell string), stdin from /dev/null, and a timeout. On timeout it
/// terminates only the child it started. Used for tmux commands, `claude --version`, `claude agents --json`, the login
/// shell's `env` and `talos-app post`.
public struct RunResult: Equatable, Sendable {
  public var status: Int32
  public var stdout: Data
  public var stderr: Data
  public var timedOut: Bool

  public init(status: Int32, stdout: Data, stderr: Data, timedOut: Bool) {
    self.status = status
    self.stdout = stdout
    self.stderr = stderr
    self.timedOut = timedOut
  }

  public var ok: Bool { status == 0 && !timedOut }
  public var out: String { String(decoding: stdout, as: UTF8.self) }
  public var err: String { String(decoding: stderr, as: UTF8.self) }
}

public enum ProcessRunner {
  /// `started` gets the child's pid once it runs and `exited` is called when it has gone, so a watcher can tell which child a caller
  /// waits on (WorkerTickWatch.swift). `everySecond` (the own-group run only) is asked while the child runs; false ends it as the time limit does.
  public static func run(
    _ argv: [String], env: [String: String]? = nil, cwd: String? = nil, timeout: Double = 10,
    started: ((Int32) -> Void)? = nil, exited: (@Sendable () -> Void)? = nil, killGroup: Bool = false, input: Data? = nil,
    everySecond: () -> Bool = { true }, onOutput: (@Sendable (Data) -> Void)? = nil
  ) -> RunResult {
    // `input` is standard input (a secret that must not be in the arguments); only the own-group run feeds it, and gives `onOutput` all of
    // the standard output so far, each time there is more
    if killGroup {
      return runInOwnGroup(
        argv, env: env, cwd: cwd, timeout: timeout, started: started, exited: exited, input: input, everySecond: everySecond, onOutput: onOutput)
    }
    guard let exe = argv.first else { return RunResult(status: 127, stdout: Data(), stderr: Data(), timedOut: false) }
    let p = Process()
    p.executableURL = URL(fileURLWithPath: exe)
    p.arguments = Array(argv.dropFirst())
    if let env { p.environment = env }
    if let cwd { p.currentDirectoryURL = URL(fileURLWithPath: cwd) }
    p.standardInput = FileHandle.nullDevice
    let outPipe = Pipe()
    let errPipe = Pipe()
    p.standardOutput = outPipe
    p.standardError = errPipe

    let done = DispatchSemaphore(value: 0)
    p.terminationHandler = { _ in
      exited?()
      done.signal()
    }
    do {
      try p.run()
    } catch {
      return RunResult(status: 127, stdout: Data(), stderr: Data("\(error)".utf8), timedOut: false)
    }
    started?(p.processIdentifier)

    let box = OutputBox()
    let readers = DispatchGroup()
    for (pipe, isOut) in [(outPipe, true), (errPipe, false)] {
      readers.enter()
      DispatchQueue.global(qos: .userInitiated).async {
        box.set(Self.drain(pipe.fileHandleForReading.fileDescriptor, until: box), isOut: isOut)
        readers.leave()
      }
    }

    var timedOut = false
    if done.wait(timeout: .now() + timeout) == .timedOut {
      timedOut = true
      p.terminate()  // SIGTERM to our own child only
      if done.wait(timeout: .now() + 2) == .timedOut {
        kill(p.processIdentifier, SIGKILL)
        _ = done.wait(timeout: .now() + 2)
      }
    }
    // A grandchild may keep a pipe open after the child exits; don't wait on it forever. The readers are told to stop and keep what
    // they read; the pipes are never closed under them (a FileHandle read on a closed descriptor raises an exception nothing catches).
    if readers.wait(timeout: .now() + 2) == .timedOut {
      box.stop()
      _ = readers.wait(timeout: .now() + 1)
    }
    let status = p.isRunning ? -1 : p.terminationStatus
    let (o, e) = box.get()
    return RunResult(status: status, stdout: o, stderr: e, timedOut: timedOut)
  }
}

extension ProcessRunner {
  /// `run` for a command that starts others (an installer, an updater): the command leads its own process group (`POSIX_SPAWN_SETPGROUP`,
  /// as the updater's helpers do), so the time limit ends the command AND everything it started, and so does a normal exit (a straggler
  /// that outlived its leader and holds the pipes is ended too). Output is read to its end like `run`.
  static func runInOwnGroup(
    _ argv: [String], env: [String: String]?, cwd: String?, timeout: Double, started: ((Int32) -> Void)?, exited: (@Sendable () -> Void)?,
    input: Data? = nil, everySecond: () -> Bool = { true }, onOutput: (@Sendable (Data) -> Void)? = nil
  ) -> RunResult {
    func failed(_ why: String) -> RunResult { RunResult(status: 127, stdout: Data(), stderr: Data(why.utf8), timedOut: false) }
    guard let exe = argv.first else { return failed("") }
    var outFds: [Int32] = [0, 0]
    var errFds: [Int32] = [0, 0]
    guard pipe(&outFds) == 0 else { return failed("pipe failed") }
    guard pipe(&errFds) == 0 else {
      close(outFds[0]); close(outFds[1])
      return failed("pipe failed")
    }
    var attr: posix_spawnattr_t?
    posix_spawnattr_init(&attr)
    defer { posix_spawnattr_destroy(&attr) }
    ChildSignals.configure(&attr, flags: POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_CLOEXEC_DEFAULT)
    posix_spawnattr_setpgroup(&attr, 0)  // a new group led by the child
    var fa: posix_spawn_file_actions_t?
    posix_spawn_file_actions_init(&fa)
    defer { posix_spawn_file_actions_destroy(&fa) }
    var inFds: [Int32] = [-1, -1]
    if input != nil, pipe(&inFds) == 0 {
      posix_spawn_file_actions_adddup2(&fa, inFds[0], 0)
    } else {
      inFds = [-1, -1]
      posix_spawn_file_actions_addopen(&fa, 0, "/dev/null", O_RDONLY, 0)
    }
    posix_spawn_file_actions_adddup2(&fa, outFds[1], 1)
    posix_spawn_file_actions_adddup2(&fa, errFds[1], 2)
    if let cwd { posix_spawn_file_actions_addchdir_np(&fa, cwd) }
    let cArgs = argv.map { strdup($0) } + [nil]
    let environment = env ?? ProcessInfo.processInfo.environment
    let cEnv = environment.map { strdup("\($0.key)=\($0.value)") } + [nil]
    defer { (cArgs + cEnv).forEach { free($0) } }
    var pid: pid_t = 0
    let rc = posix_spawn(&pid, exe, &fa, &attr, cArgs, cEnv)
    close(outFds[1]); close(errFds[1])
    if inFds[0] >= 0 { close(inFds[0]) }
    guard rc == 0 else {
      if inFds[1] >= 0 { close(inFds[1]) }
      close(outFds[0]); close(errFds[0])
      return failed("could not start \(exe) (error \(rc))")
    }
    started?(pid)
    if inFds[1] >= 0, let input {
      // a child that exits before it reads must not kill us with SIGPIPE; the input is small (a link), well under the pipe's size
      _ = fcntl(inFds[1], F_SETNOSIGPIPE, 1)
      input.withUnsafeBytes { raw in
        var off = 0
        while off < raw.count {
          let n = write(inFds[1], raw.baseAddress! + off, raw.count - off)
          if n < 0 && errno == EINTR { continue }
          if n <= 0 { break }
          off += n
        }
      }
      close(inFds[1])
    }
    let box = OutputBox()
    let readers = DispatchGroup()
    for (fd, isOut) in [(outFds[0], true), (errFds[0], false)] {
      readers.enter()
      DispatchQueue.global(qos: .userInitiated).async {
        var data = Data()
        var buf = [UInt8](repeating: 0, count: 8192)
        while true {
          let n = read(fd, &buf, buf.count)
          if n > 0 {
            data.append(buf, count: n)
            if isOut { onOutput?(data) }
          } else if n < 0 && errno == EINTR { continue } else { break }
        }
        close(fd)
        box.set(data, isOut: isOut)
        readers.leave()
      }
    }
    var status: Int32 = 0
    func reaped() -> Bool { waitpid(pid, &status, WNOHANG) == pid }
    var timedOut = false
    var done = reaped()
    let deadline = Date().addingTimeInterval(timeout)
    var nextAsk = Date()
    while !done {
      var goesOn = true
      if Date() >= nextAsk {
        goesOn = everySecond()
        nextAsk = Date().addingTimeInterval(1)
      }
      if Date() >= deadline || !goesOn {
        timedOut = true
        killpg(pid, SIGTERM)
        let grace = Date().addingTimeInterval(2)
        while !done, Date() < grace { usleep(20_000); done = reaped() }
        if !done {
          killpg(pid, SIGKILL)
          let last = Date().addingTimeInterval(2)
          while !done, Date() < last { usleep(20_000); done = reaped() }
        }
        break
      }
      usleep(20_000)
      done = reaped()
    }
    exited?()
    // the leader is gone (or ended): whatever it left in its group goes too, so no pipe stays open and nothing keeps running
    killpg(pid, SIGTERM)
    usleep(50_000)
    killpg(pid, SIGKILL)
    _ = readers.wait(timeout: .now() + 3)
    let (o, e) = box.get()
    let code: Int32
    if !done { code = -1 } else if (status & 0x7f) == 0 { code = (status >> 8) & 0xff } else { code = 128 + (status & 0x7f) }
    return RunResult(status: code, stdout: o, stderr: e, timedOut: timedOut)
  }
}

extension ProcessRunner {
  /// Everything `fd` gives until end of file, or until `box` is told to stop. Non-blocking reads behind a short poll, so a pipe a grandchild
  /// keeps open is left without closing it under a read; plain read(2), which reports an error instead of raising.
  static func drain(_ fd: Int32, until box: OutputBox, onData: ((Data) -> Void)? = nil) -> Data {
    _ = fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK)
    var data = Data()
    var buf = [UInt8](repeating: 0, count: 65_536)
    while true {
      let n = buf.withUnsafeMutableBytes { read(fd, $0.baseAddress, $0.count) }
      if n > 0 {
        data.append(contentsOf: buf[0..<n])
        onData?(data)
        continue
      }
      if n == 0 { return data }  // end of file
      if errno == EINTR { continue }
      guard errno == EAGAIN || errno == EWOULDBLOCK, !box.stopped else { return data }
      var p = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
      _ = poll(&p, 1, 100)
    }
  }
}

final class OutputBox: @unchecked Sendable {
  private let lock = NSLock()
  private var out = Data()
  private var err = Data()
  private var stopFlag = false
  func stop() {
    lock.lock()
    defer { lock.unlock() }
    stopFlag = true
  }
  var stopped: Bool {
    lock.lock()
    defer { lock.unlock() }
    return stopFlag
  }
  func set(_ d: Data, isOut: Bool) {
    lock.lock()
    defer { lock.unlock() }
    if isOut { out = d } else { err = d }
  }
  func get() -> (Data, Data) {
    lock.lock()
    defer { lock.unlock() }
    return (out, err)
  }
}
