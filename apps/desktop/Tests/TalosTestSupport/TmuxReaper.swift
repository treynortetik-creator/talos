import Foundation

/// Ends the private tmux servers of a test run that never reached its teardown. A rig's `defer` (or `close()`) ends its own server,
/// but a run that is killed (a time limit, a crash, Ctrl-C) runs none of them, and the app's tmux.conf keeps a dead pane on screen
/// (`remain-on-exit`), so such a server stays for ever.
///
/// One watcher per test process, in a session of its own so the signal that ends the run's process group does not end it too. It
/// waits for that process to go, then ends the servers whose socket name carries that process's own pid (`talos-test-<pid>-…` and
/// `talos-test-rv-<pid>-…`) and no other: another run's servers, and the owner's `talos`, never match.
public enum TmuxReaper {
  private static let own: Void = { _ = start(watching: getpid()) }()

  /// Call before this test process makes its first tmux server. Does something once.
  public static func watchThisRun() { _ = own }

  /// The watcher for `pid`'s servers. False when it could not be started.
  public static func start(watching pid: Int32, socketDir: String = "/tmp/tmux-\(getuid())") -> Bool {
    guard
      let tmux = ["/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux"].first(where: {
        FileManager.default.isExecutableFile(atPath: $0)
      })
    else { return false }
    let script = """
      while kill -0 "$1" 2>/dev/null; do sleep 1; done
      for s in "$2/talos-test-$1-"* "$2/talos-test-rv-$1-"*; do
        [ -e "$s" ] || continue
        "$3" -S "$s" kill-server 2>/dev/null
        rm -f "$s"
      done
      """
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/bin/perl")
    // fork, then setsid in the child: the parent ends at once (nothing here waits on the watcher)
    p.arguments = [
      "-MPOSIX", "-e", "exit 0 if fork; POSIX::setsid(); exec @ARGV", "/bin/sh", "-c", script, "tmux-reaper", "\(pid)", socketDir, tmux,
    ]
    p.environment = ["PATH": "/usr/bin:/bin"]
    p.standardInput = FileHandle.nullDevice
    p.standardOutput = FileHandle.nullDevice
    p.standardError = FileHandle.nullDevice
    guard (try? p.run()) != nil else { return false }
    p.waitUntilExit()
    return p.terminationStatus == 0
  }
}
