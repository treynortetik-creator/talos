import Foundation
import Testing
@testable import TalosSupervisor

/// #1349: a child started with raw posix_spawn inherited the caller's ignored and blocked signals, so `kill` never stopped it and its
/// `alarm` never fired. These tests put the test process in that state, spawn through the app's real paths, and look at the child.
@Suite("ChildSignals", .serialized)
struct ChildSignalsTests {
  /// Ignores SIGTERM and SIGALRM and blocks them (plus SIGUSR1) on THIS thread, runs `body`, then puts every bit back.
  /// Sync on purpose: the mask is per thread, and the spawn must happen on the thread that set it.
  private func withHostileSignals<T>(_ body: () -> T) -> T {
    var oldTerm = sigaction(), oldAlrm = sigaction()
    var ign = sigaction()
    ign.__sigaction_u.__sa_handler = SIG_IGN
    sigemptyset(&ign.sa_mask)
    sigaction(SIGTERM, &ign, &oldTerm)
    sigaction(SIGALRM, &ign, &oldAlrm)
    var block = sigset_t(), oldMask = sigset_t()
    sigemptyset(&block)
    for s in [SIGTERM, SIGALRM, SIGUSR1] { sigaddset(&block, s) }
    pthread_sigmask(SIG_BLOCK, &block, &oldMask)
    defer {
      pthread_sigmask(SIG_SETMASK, &oldMask, nil)
      sigaction(SIGTERM, &oldTerm, nil)
      sigaction(SIGALRM, &oldAlrm, nil)
    }
    return body()
  }

  private static let probe = """
    use POSIX; my $m = POSIX::SigSet->new; sigprocmask(SIG_BLOCK, undef, $m);
    print "term=", ($SIG{TERM} // "DEF"), " alrm=", ($SIG{ALRM} // "DEF"), " usr1blocked=", $m->ismember(SIGUSR1), "\\n";
    """
  private static let clean = "term=DEF alrm=DEF usr1blocked=0"

  @Test func ownGroupChildDiesOnSigterm() {
    let r = withHostileSignals {
      ProcessRunner.run(["/bin/sh", "-c", "kill -TERM $$; echo survived"], timeout: 20, killGroup: true)
    }
    #expect(!r.out.contains("survived"), "SIGTERM did not stop the child")
    #expect(r.status == 128 + SIGTERM)
  }

  @Test func detachedChildStartsClean() throws {
    let log = NSTemporaryDirectory() + "talos-child-signals-\(UUID().uuidString).log"
    defer { try? FileManager.default.removeItem(atPath: log) }
    let pid = withHostileSignals { AutoUpdater.spawnDetached(["/usr/bin/perl", "-e", Self.probe], [:], log) }
    let p = try #require(pid)
    var st: Int32 = 0
    waitpid(p, &st, 0)
    let out = (try? String(contentsOfFile: log, encoding: .utf8)) ?? ""
    #expect(out.trimmingCharacters(in: .whitespacesAndNewlines) == Self.clean, "got: \(out)")
  }

}
