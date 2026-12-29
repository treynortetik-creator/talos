import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

/// The sign-in step against a FAKE claude executable in a temp folder. The real `claude` is never run.
/// The fakes are shell scripts driven by files in their own folder (`auth-ok`, `login-runs`), so a test reads what they saw.
final class FakeTools {
  let dir = TestTemp.base + "onboarding-fakes-\(UUID().uuidString)"
  var bin: String { dir + "/bin" }
  var claude: String { bin + "/claude" }
  var env: [String: String] { ["PATH": bin + ":/usr/bin:/bin", "FAKE_DIR": dir] }

  init(claude: String? = FakeTools.defaultClaude) throws {
    try FileManager.default.createDirectory(atPath: bin, withIntermediateDirectories: true)
    for (name, body) in [("claude", claude)] {
      guard let body else { continue }
      try ("#!/bin/bash\n" + body + "\n").write(toFile: bin + "/" + name, atomically: true, encoding: .utf8)
      chmod(bin + "/" + name, 0o755)
    }
  }

  func remove() { try? FileManager.default.removeItem(atPath: dir) }
  /// The pid the fake wrote to `name`, once it is whole. The shell makes the file before it writes the number, so a file that
  /// exists can still be empty, and an empty one read as pid 0 makes `kill(0, 0)` ask about the test's own group. 0: never written.
  func pid(_ name: String, within seconds: Double = 60) -> Int32 {
    let w = waitUntil(timeout: seconds, observe: { read(name) }) { $0.hasSuffix("\n") }
    return w.ok ? Int32(w.last.trimmingCharacters(in: .whitespacesAndNewlines)) ?? 0 : 0
  }
  func exists(_ name: String) -> Bool { FileManager.default.fileExists(atPath: dir + "/" + name) }
  func read(_ name: String) -> String { (try? String(contentsOfFile: dir + "/" + name, encoding: .utf8)) ?? "" }
  func signIn() { FileManager.default.createFile(atPath: dir + "/auth-ok", contents: Data()) }

  /// `--version`; `auth status [--json]` exits 0 with {"loggedIn":true} only when `auth-ok` exists (FAKE_STATUS_HANG=1: it never
  /// answers); `auth login` runs in a pty like the real one and, per FAKE_LOGIN: `ok` (browser redirect: signs in after
  /// FAKE_LOGIN_DELAY), `url` (prints the sign-in URL, signs in once the file `opened` exists), `paste` (prints the URL and a
  /// "Paste code here" prompt, reads a line, writes it to `code-received`, signs in only for GOODCODE), `fail`, `hang`. It prints
  /// a fake secret and starts a background child, to show neither is read and the child dies with the group. `urlfail` prints the URL
  /// and fails once the file `url-seen` exists (the test writes it when the link reached the screen; 15 s at most), so the link is
  /// on the screen for as long as a busy machine needs to show it, and the login still ends. `pasteburst` is `paste` the way the
/// real Claude Code reads it (2.1.322, OBSERVED on Titan): one read of more than 64 bytes is a paste and its Enter is dropped, so
/// a code and its Return in one write never submit; it signs in only for FAKE_GOODCODE.
  static let defaultClaude = """
    case "$1 $2" in
      "--version "*) echo "2.1.312 (Claude Code)"; exit 0 ;;
      "auth status") echo status >> "$FAKE_DIR/events"; echo "${BROWSER-unset}" > "$FAKE_DIR/browser-status"; [ "${FAKE_STATUS_HANG:-}" = 1 ] && exec sleep 60
        [ -f "$FAKE_DIR/auth-ok" ] && { echo '{"loggedIn":true,"token":"SECRET-TOKEN-123"}'; exit 0; }
        echo '{"loggedIn":false}'; exit 1 ;;
      "auth login") echo "${BROWSER-unset}" > "$FAKE_DIR/browser-login"; echo $$ > "$FAKE_DIR/login-runs"; echo x >> "$FAKE_DIR/login-starts"; sleep 60 & echo $! > "$FAKE_DIR/child-pid"
        URL='https://claude.ai/oauth/authorize?code=true&client_id=abc&state=SECRETSTATE'
        case "${FAKE_LOGIN:-ok}" in
          ok) echo "Opening browser to sign in..."; sleep "${FAKE_LOGIN_DELAY:-0.3}"; touch "$FAKE_DIR/auth-ok"; exit 0 ;;
          url) echo "Opening browser to sign in..."; echo "If the browser did not open, visit:"; echo "$URL"
            while [ ! -f "$FAKE_DIR/opened" ]; do sleep 0.1; done; touch "$FAKE_DIR/auth-ok"; exit 0 ;;
          paste) echo "Opening browser to sign in..."; echo "$URL"; printf 'Paste code here if prompted > '
            read -r code; echo "$code" > "$FAKE_DIR/code-received"
            [ "$code" = GOODCODE ] && { touch "$FAKE_DIR/auth-ok"; exit 0; }; exit 1 ;;
          pasteburst) echo "Opening browser to sign in..."; echo "$URL"; /bin/stty raw -echo  # raw before the prompt: no early cooked read
            printf 'Paste code here if prompted > '
            exec /usr/bin/perl -e '
              my $buf = "";
              while (sysread(STDIN, my $c, 4096)) {
                $c =~ s/\\r//g if length($c) > 64;  # like Claude Code: a burst over 64 bytes is a paste, and its Enter is dropped
                $buf .= $c;
                if ($buf =~ s/\\r.*//s) {
                  open(my $f, ">", "$ENV{FAKE_DIR}/code-received"); print $f "$buf\\n"; close($f);
                  if ($buf eq $ENV{FAKE_GOODCODE}) { open(my $g, ">", "$ENV{FAKE_DIR}/auth-ok"); close($g); exit 0 }
                  exit 1;
                }
              }
              exit 1' ;;
          fail) echo login-ended >> "$FAKE_DIR/events"; exit 1 ;;
          urlfail) echo "$URL"; n=0; while [ ! -f "$FAKE_DIR/url-seen" ] && [ $n -lt 300 ]; do sleep 0.05; n=$((n+1)); done; exit 1 ;;
          hang) exec sleep 60 ;;
          swallow) echo "$URL"; printf 'Paste code here if prompted > '  # takes a code and never answers it
            read -r code; echo "$code" > "$FAKE_DIR/code-received"; exec sleep 60 ;;
        esac ;;
    esac
    exit 2
    """
}

final class ScreenLog: @unchecked Sendable {
  private let lock = NSLock()
  private var items: [ClaudeLoginScreen] = []
  func add(_ s: ClaudeLoginScreen) { lock.withLock { items.append(s) } }
  var all: [ClaudeLoginScreen] { lock.withLock { items } }
  var url: String? { all.compactMap(\.url).last }
  var wantsCode: Bool { all.contains { $0.wantsCode } }
}

@Suite("Onboarding: Sign in to Claude", .serialized)
struct OnboardingSignInTests {
  /// A limit a test means to run out: long enough that the fake login has started and written its pids first.
  static let shortLimit = 8.0
  /// The status check of a sign-in that is already done is a real process, started beside a loaded machine's other suites: its limit grows
  /// with the wait scale as every wait does (production keeps ClaudeSignInPlan.statusTimeout). The tests of a hung status pass their own short one.
  static let statusLimit = ClaudeSignInPlan.statusTimeout * waitScale

  private func env(_ t: FakeTools, _ extra: [String: String] = [:]) -> [String: String] { t.env.merging(extra) { _, new in new } }

  @Test func notSignedInRunsLoginThenPollsUntilStatusSaysYes() async throws {
    let t = try FakeTools()
    defer { t.remove() }
    let o = await ClaudeSignIn.run(claude: t.claude, env: env(t, ["FAKE_LOGIN": "ok", "FAKE_LOGIN_DELAY": "0.5"]), interval: 0.1, limit: 60, statusTimeout: Self.statusLimit)
    #expect(o == .signedIn)
    #expect(t.exists("login-runs"))
    #expect(!o.message.contains("SECRET"))
  }

  @Test func theTimeLimitEndsThePollAndTheLoginProcess() async throws {
    let t = try FakeTools()
    defer { t.remove() }
    // The limit also covers the login's own start (a pty, then bash writing its pid): 1 s ran out before it on a busy machine.
    let o = await ClaudeSignIn.run(claude: t.claude, env: env(t, ["FAKE_LOGIN": "hang"]), interval: 0.1, limit: Self.shortLimit, statusTimeout: Self.statusLimit)
    #expect(o == .timedOut)
    let pid = t.pid("login-runs", within: 5)
    #expect(pid > 0)
    #expect(waitUntil(timeout: 20) { kill(pid, 0) != 0 }, "the login this started is not left running")
  }

  /// A real sign-in code is longer than 64 characters. Claude Code takes a burst that long as a paste and drops an Enter inside
  /// it, so the code and its Return must be two writes, or the login waits for ever (Titan, 11/18: 89 chars in one write, no
  /// answer in 45 s; the code, then a lone Return, answered in 2 to 6 s).
  @Test func aLongCodeIsSubmittedEvenWhenAPasteSwallowsItsEnter() async throws {
    let t = try FakeTools()
    defer { t.remove() }
    let code = "GOOD" + String(repeating: "x7Q", count: 28) + "#state"  // 94 characters, like a real code#state
    let e = env(t, ["FAKE_LOGIN": "pasteburst", "FAKE_GOODCODE": code])
    let session = ClaudeLoginSession(claude: t.claude, env: e)
    let claude = t.claude
    let sent = ScreenLog()
    let log = ScreenLog()
    let o = await ClaudeSignIn.run(
      claude: claude, env: e, interval: 0.1, limit: 60, statusTimeout: Self.statusLimit, session: session,
      onScreen: { s in
        log.add(s)
        if s.wantsCode, sent.all.isEmpty { sent.add(s); session.submit(code: code) }
      })
    #expect(t.read("code-received").trimmingCharacters(in: .whitespacesAndNewlines) == code, "the Return reached the CLI after the code")
    #expect(o == .signedIn)
    #expect(log.wantsCode && log.url != nil)
    for s in log.all { #expect(!"\(s)".contains(code) && !"\(s)".contains("x7Qx7Q"), "the code never reaches a log line") }
  }

  @Test func reopeningTheWindowFindsTheSameSignInAndNeverStartsASecondLogin() async throws {
    let t = try FakeTools()
    defer { t.remove() }
    let c = ClaudeSignInCoordinator()
    defer { c.stopNow() }
    let e = env(t, ["FAKE_LOGIN": "hang"])
    #expect(c.start(claude: t.claude, env: e, interval: 0.1, limit: 60, statusTimeout: Self.statusLimit))
    _ = waitUntil(timeout: 20) { t.exists("login-runs") }
    // the window closes and a new one opens: it asks again
    #expect(!c.start(claude: t.claude, env: e, interval: 0.1, limit: 60, statusTimeout: Self.statusLimit), "a second start is refused")
    #expect(c.isRunning)
    if case .waiting = c.state {} else { Issue.record("the reopened window sees a sign-in in progress: \(c.state)") }
    // timing-ok: a negative window; a second login would show within it, and no event marks "never"
    try await Task.sleep(nanoseconds: 500_000_000)
    #expect(t.read("login-starts").split(separator: "\n").count == 1, "one login only")
  }

  /// #2440: the fake's status says "signed in" all along, as the real one does for a revoked token. A login still runs, status alone
  /// does not finish it, and a login that fails is not a success.
  @Test func aNeededSignInRunsTheLoginAndIsNotDoneByStatusAlone() async throws {
    let t = try FakeTools()
    defer { t.remove() }
    t.signIn()
    let failed = await ClaudeSignIn.run(
      claude: t.claude, env: env(t, ["FAKE_LOGIN": "fail"]), interval: 0.1, limit: 60, statusTimeout: Self.statusLimit, needed: true)
    #expect(failed == .loginEndedNotSignedIn)
    let done = await ClaudeSignIn.run(
      claude: t.claude, env: env(t, ["FAKE_LOGIN": "ok", "FAKE_LOGIN_DELAY": "1"]), interval: 0.1, limit: 60,
      statusTimeout: Self.statusLimit, needed: true)
    #expect(done == .signedIn)
    #expect(t.read("login-starts").split(separator: "\n").count == 2)
  }

  @Test func claudeIsNeverRunByABareNameOrWhenMissing() async throws {
    let t = try FakeTools()
    defer { t.remove() }
    #expect(await ClaudeSignIn.run(claude: nil, env: env(t)) == .noClaude)
    #expect(await ClaudeSignIn.run(claude: "claude", env: env(t)) == .noClaude, "a bare name would be found on PATH: refused")
    #expect(await ClaudeSignIn.run(claude: t.dir + "/nope", env: env(t)) == .noClaude)
    #expect(ClaudeSignIn.check(claude: "claude", env: env(t)) == .unknown)
    #expect(!t.exists("login-runs"))
  }
}
