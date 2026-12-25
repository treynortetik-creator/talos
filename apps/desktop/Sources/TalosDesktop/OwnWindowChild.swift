import Darwin
import Foundation
import TalosDesktopCore

/// The one run of the pairing command, on two pipes: no terminal, no screen, nothing of it kept. What it prints on its
/// error side is dropped.
@MainActor
final class OwnWindowChild {
  /// Names that mark an agent's shell: the program refuses to run when one is there at all.
  static let agentNames = ["CLAUDECODE", "TALOS_APP_WORKER_NONCE", "TALOS_APP_WORKER_THREAD", "TALOS_SESSION_ROLE"]

  /// One line of its output; nil: too long.
  var onLine: ((Data?) -> Void)?
  var onEnd: (() -> Void)?
  private let process = Process()
  private let input = Pipe()
  private let output = Pipe()
  private var buffer = OwnWindowLineBuffer()
  private var over = false

  func start(command: [String], env: [String: String]) -> Bool {
    guard let program = command.first else { return false }
    process.executableURL = URL(fileURLWithPath: program)
    process.arguments = Array(command.dropFirst())
    process.environment = env.filter { !Self.agentNames.contains($0.key) }
    process.standardInput = input
    process.standardOutput = output
    process.standardError = FileHandle.nullDevice
    // a child that is gone before it reads must not take the app with it
    _ = fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
    process.terminationHandler = { @Sendable p in
      guard p.terminationStatus != 0 else { return }
      let how = p.terminationReason == .exit ? "status" : "signal"
      PlainFailure.log("own window", "program ended with \(how) \(p.terminationStatus)")
    }
    do { try process.run() } catch {
      PlainFailure.log("own window", "program not started: \(PlainFailure.codes(error))")
      return false
    }
    let pipe = output
    Thread.detachNewThread { [self] in  // held until the output ends
      let fd = pipe.fileHandleForReading.fileDescriptor
      var bytes = [UInt8](repeating: 0, count: 4096)
      while true {
        let n = bytes.withUnsafeMutableBytes { Darwin.read(fd, $0.baseAddress, $0.count) }
        if n < 0, errno == EINTR { continue }
        if n <= 0 { break }
        let chunk = Data(bytes[0..<n])
        DispatchQueue.main.async { MainActor.assumeIsolated { self.took(chunk) } }
      }
      DispatchQueue.main.async { MainActor.assumeIsolated { self.ended() } }
    }
    return true
  }

  private func took(_ chunk: Data) {
    for line in buffer.take(chunk) {
      if over { return }
      onLine?(line)
    }
  }

  private func ended() {
    guard !over else { return }
    onEnd?()
  }

  func send(_ line: String) {
    guard !over else { return }
    let fd = input.fileHandleForWriting.fileDescriptor
    let data = Array((line + "\n").utf8)
    var sent = 0
    while sent < data.count {
      let n = data.withUnsafeBytes { Darwin.write(fd, $0.baseAddress! + sent, data.count - sent) }
      if n < 0, errno == EINTR { continue }
      if n <= 0 { return }  // gone: its output's end says so
      sent += n
    }
  }

  /// Closing its input is the polite end (the program withdraws its code); one that stays is ended, then killed.
  func end() {
    guard !over else { return }
    over = true
    try? input.fileHandleForWriting.close()
    Task { @MainActor in
      try? await Task.sleep(nanoseconds: 2_000_000_000)
      guard self.process.isRunning else { return }
      self.process.terminate()
      try? await Task.sleep(nanoseconds: 2_000_000_000)
      if self.process.isRunning { kill(self.process.processIdentifier, SIGKILL) }
    }
  }

  /// The app is quitting: there is no later.
  func endNow() {
    over = true
    try? input.fileHandleForWriting.close()
    if process.isRunning { process.terminate() }
  }
}
