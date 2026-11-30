import Foundation
import SwiftTerm
import TalosDesktopCore

/// The remote shell's own pty: a fresh login shell (no tmux, no socket anyone could send keys through), and a headless SwiftTerm `Terminal` fed
/// every byte the shell prints, for keyframes and for the terminal's own answers. Every method, and every callback, runs on `queue`.
///
/// What it does with the clipboard: nothing. The headless terminal refuses OSC 52 (set and read) and the kitty clipboard protocol, the same rules
/// the Terminal pane's `ShellClipboardGuard` holds on its view, so what the shell prints can never reach the Mac's clipboard or ask for it.
/// What the terminal answers to a program that asks (where the cursor is, what kind of terminal this is) goes back into the shell from here;
/// the viewer's own terminal never answers (the page drops its replies).
final class RemoteShellPty: LocalProcessDelegate, TerminalDelegate, @unchecked Sendable {
  /// Output is sent in pieces of at most this many bytes (`out`'s limit) and waits this long to be joined with what follows.
  static let outChunk = RemoteShellWire.outMaxBytes
  static let coalesceSeconds = 0.016
  /// What is waiting this long is sent at once: a shell that prints faster than the socket takes is slowed, not buffered without end.
  static let flushAt = 64 * 1024

  private let queue: DispatchQueue
  private var process: LocalProcess!
  private var terminal: Terminal!
  private(set) var cols: Int
  private(set) var rows: Int
  /// Every byte the shell has printed so far: the offset of the next one.
  private(set) var fed: UInt64 = 0
  private var pending: [UInt8] = []
  private var pendingAt: UInt64 = 0
  private var flushScheduled = false
  private var keysFd: Int32 = -1
  /// The terminal's replies that the pty has not taken yet (never more than `replyCap` bytes).
  private var replies: [UInt8] = []
  private var replyRetryScheduled = false
  static let replyCap = 4096
  static let replyRetrySeconds = 0.05
  /// The shell's pid and when it started (the pid is only its own while it is the process that started then). Kept here: SwiftTerm sets its
  /// `shellPid` to 0 once the shell has exited, before it says so, and what the shell left running still has to be ended.
  private var leader: pid_t = 0
  private var leaderStarted: UInt64 = 0
  private var ended = false
  private var hungUp = false
  private let onOut: (UInt64, [UInt8]) -> Void
  private let onExit: () -> Void
  private let startTimeOf: (pid_t) -> UInt64?
  /// A start that was undone because the shell's start time could not be read: a shell that cannot be told apart from another process with its
  /// pid later cannot be signalled safely, so it is not left running.
  private(set) var refusedForNoStartTime = false

  /// `onOut(at, bytes)`: output of at most `outChunk` bytes, `at` its offset. `onExit`: the shell ended (once).
  init(
    queue: DispatchQueue, cols: Int, rows: Int, startTimeOf: @escaping (pid_t) -> UInt64? = { RemoteShellProcs.started(of: $0) },
    onOut: @escaping (UInt64, [UInt8]) -> Void, onExit: @escaping () -> Void
  ) {
    self.startTimeOf = startTimeOf
    self.queue = queue
    self.cols = cols
    self.rows = rows
    self.onOut = onOut
    self.onExit = onExit
    var opts = TerminalOptions.default
    opts.cols = cols
    opts.rows = rows
    opts.scrollback = RemoteShellKeyframe.maxHistory
    terminal = Terminal(delegate: self, options: opts)
    process = LocalProcess(delegate: self, dispatchQueue: queue)
  }

  deinit { if keysFd >= 0 { Darwin.close(keysFd) } }

  /// The shell's pid (it leads its own session and process group), 0 when it is not running.
  var pid: pid_t { process.shellPid }

  /// Whether the descriptor the replies are written to is O_NONBLOCK (SwiftTerm sets it on the pty's open file description, which this one
  /// shares). `flushReplies` never waits only while this is true; a test holds it.
  var replyFdIsNonBlocking: Bool { keysFd >= 0 && (fcntl(keysFd, F_GETFL) & O_NONBLOCK) != 0 }

  func start(_ l: RemoteShellLaunch) -> Bool {
    let env = l.environment.keys.sorted().map { "\($0)=\(l.environment[$0] ?? "")" }
    guard case .success = process.startProcessChecked(
      executable: l.executable, args: l.args, environment: env, execName: l.execName, currentDirectory: l.folder)
    else { return false }
    // The shell is our own unreaped child, so its pid is safe to signal here. With no start time the family walk could never tell it from
    // another process later, so it is killed now and the open is refused.
    guard let t = startTimeOf(process.shellPid), t != 0 else {
      refusedForNoStartTime = true
      ended = true  // the exit of the shell killed here is not an end of a session
      kill(process.shellPid, SIGKILL)
      return false
    }
    leader = process.shellPid
    leaderStarted = t
    keysFd = fcntl(process.childfd, F_DUPFD_CLOEXEC, 0)
    return keysFd >= 0
  }

  // MARK: into the shell

  /// Writes to the shell's input. True only when every byte was taken. The pty is non-blocking: a shell that does not read for a second fails
  /// the write, and the caller ends the session (nothing is retried, so nothing can arrive twice).
  func write(_ bytes: [UInt8]) -> Bool {
    guard keysFd >= 0, !ended else { return false }
    var done = 0
    let until = Date().addingTimeInterval(1)
    while done < bytes.count {
      let n = bytes.withUnsafeBytes { Darwin.write(keysFd, $0.baseAddress! + done, bytes.count - done) }
      if n > 0 {
        done += n
      } else if n < 0, errno == EINTR {
        continue
      } else if n < 0, errno == EAGAIN, Date() < until {
        var p = pollfd(fd: keysFd, events: Int16(POLLOUT), revents: 0)
        _ = poll(&p, 1, 50)
      } else {
        return false
      }
    }
    return true
  }

  func resize(cols: Int, rows: Int) {
    guard !ended else { return }
    self.cols = cols
    self.rows = rows
    terminal.terminalLock.withLock { terminal.resize(cols: cols, rows: rows) }
    var size = winsize(ws_row: UInt16(rows), ws_col: UInt16(cols), ws_xpixel: 0, ws_ypixel: 0)
    _ = process.updateWindowSize(&size)
  }

  // MARK: out of the shell

  /// Sends what is waiting now (the caller is about to say something that must come after it, a keyframe).
  func flushNow() {
    flushScheduled = false
    guard !pending.isEmpty else { return }
    var off = 0
    let at = pendingAt
    let all = pending
    pending = []
    while off < all.count {
      let n = min(Self.outChunk, all.count - off)
      onOut(at + UInt64(off), Array(all[off..<(off + n)]))
      off += n
    }
  }

  /// A keyframe for the offset the output has reached. Flushes first, so the next `out` continues from it.
  func keyframe() -> (at: UInt64, bytes: [UInt8])? {
    flushNow()
    guard let bytes = RemoteShellKeyframe.render(terminal) else { return nil }
    return (fed, bytes)
  }

  // MARK: ending it

  /// Ends the shell: SIGHUP to everything it started (its whole family, `RemoteShellProcs`: the shell's group, the groups job control gave its
  /// background jobs, whatever ignores or escapes), then SIGKILL `seconds` later to what is still there. Only this shell's own processes are
  /// signalled, each by pid and start time.
  func hangUp(killAfter seconds: Double = 2) {
    guard !hungUp else { return }
    hungUp = true
    ended = true
    replies = []
    let leader = self.leader
    let started = leaderStarted
    if leader > 1 {
      let family = RemoteShellProcs.family(leader: leader, leaderStarted: started, snapshot: RemoteShellProcs.snapshot())
      RemoteShellProcs.signal(family, SIGHUP)
      queue.asyncAfter(deadline: .now() + seconds) {
        RemoteShellProcs.signal(RemoteShellProcs.familyOfSurvivors(family, leader: leader, leaderStarted: started, snapshot: RemoteShellProcs.snapshot()), SIGKILL)
      }
    }
    if keysFd >= 0 {
      Darwin.close(keysFd)
      keysFd = -1
    }
  }

  // MARK: LocalProcessDelegate

  func processTerminated(_ source: LocalProcess, exitCode: Int32?) {
    flushNow()
    let alreadyEnded = ended
    ended = true
    if !alreadyEnded { onExit() }
  }

  func processFailedToStart(_ source: LocalProcess, error: LocalProcessError) {}

  func dataReceived(slice: ArraySlice<UInt8>) {
    guard !hungUp else { return }
    terminal.terminalLock.withLock { terminal.feed(buffer: slice) }
    if pending.isEmpty { pendingAt = fed }
    pending.append(contentsOf: slice)
    fed += UInt64(slice.count)
    if pending.count >= Self.flushAt {
      flushNow()
    } else if !flushScheduled {
      flushScheduled = true
      queue.asyncAfter(deadline: .now() + Self.coalesceSeconds) { [weak self] in
        guard let self, self.flushScheduled else { return }
        self.flushNow()
      }
    }
  }

  func getWindowSize() -> winsize { winsize(ws_row: UInt16(rows), ws_col: UInt16(cols), ws_xpixel: 0, ws_ypixel: 0) }

  // MARK: TerminalDelegate

  /// What the terminal answers to the shell (cursor position, device attributes): into the shell's input, like a real terminal's replies. These
  /// are written from inside the terminal's own `feed` on the queue, so they never wait: a shell that asks thousands of times and never reads
  /// would otherwise hold the queue (and with it Close, the bridge's close, a dropped connection and the time limits). What the pty does not take
  /// at once waits in a small buffer and is offered again a moment later; what does not fit in it is dropped, like a real terminal's input
  /// buffer that nobody reads.
  func send(source: Terminal, data: ArraySlice<UInt8>) {
    guard !ended, keysFd >= 0 else { return }
    replies.append(contentsOf: data.prefix(max(0, Self.replyCap - replies.count)))
    flushReplies()
  }

  private func flushReplies() {
    while !replies.isEmpty, keysFd >= 0 {
      let n = replies.withUnsafeBytes { Darwin.write(keysFd, $0.baseAddress!, $0.count) }
      if n > 0 {
        replies.removeFirst(n)
      } else if n < 0, errno == EINTR {
        continue
      } else {
        if !(n < 0 && errno == EAGAIN) { replies = [] }  // a pty that cannot be written to at all keeps nothing
        break
      }
    }
    guard !replies.isEmpty, !replyRetryScheduled else { return }
    replyRetryScheduled = true
    queue.asyncAfter(deadline: .now() + Self.replyRetrySeconds) { [weak self] in
      guard let self else { return }
      self.replyRetryScheduled = false
      if !self.ended { self.flushReplies() }
    }
  }

  // The clipboard: refused, every way it can be asked (the defaults say the same; this says it where it is read).
  /// How many times the shell asked to set the clipboard, and to read it: each one is answered with nothing (a test counts them).
  private(set) var clipboardWrites = 0
  private(set) var clipboardReads = 0
  func clipboardCopy(source: Terminal, content: TerminalData) { clipboardWrites += 1 }
  func clipboardRead(source: Terminal) -> TerminalData? {
    clipboardReads += 1
    return nil
  }
  func clipboardReadRequest(source: Terminal, selection: String) -> Bool {
    clipboardReads += 1
    return false
  }
  func kittyClipboardCapabilities(source: Terminal) -> KittyClipboardCapabilities { [] }
}
