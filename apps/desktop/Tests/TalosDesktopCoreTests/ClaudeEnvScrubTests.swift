import Foundation
import Testing
@testable import TalosDesktopCore

/// What another Claude session's shell leaves in the environment (observed 2026-11-03: Claude Code turned transcript
/// saving off because of CLAUDE_CODE_CHILD_SESSION).
let pollutedClaudeEnv: [String: String] = [
  "CLAUDE_CODE_CHILD_SESSION": "1", "CLAUDE_CODE_SESSION_ID": "0f1e2d3c-4b5a-4968-8776-655443322110",
  "CLAUDE_CODE_SESSION_ATTENDED": "1", "CLAUDE_CODE_BRIDGE_SESSION_ID": "bridge_x",
  "CLAUDE_CODE_MESSAGING_SOCKET": "/tmp/s.sock", "CLAUDE_CODE_MESSAGING_TOKEN": "tok",
  "CLAUDE_CODE_EXECPATH": "/home/alex/.local/bin/claude", "CLAUDE_CODE_ENTRYPOINT": "cli",
  "CLAUDE_CODE_SSE_PORT": "5555", "CLAUDE_CODE_SOMETHING_NEW": "1", "CLAUDECODE": "1", "CLAUDE_PID": "123",
  "CLAUDE_EFFORT": "high", "TMUX": "/tmp/tmux-1/x,1,0", "TMUX_PANE": "%3",
]

let claudeKeepList: [String: String] = [
  "CLAUDE_CODE_AUTO_COMPACT_WINDOW": "400000", "CLAUDE_CODE_MAX_OUTPUT_TOKENS": "64000",
]

@Suite("ClaudeEnvScrub")
struct ClaudeEnvScrubTests {
  let base = ["PATH": "/usr/bin:/bin", "HOME": "/home/alex", "LANG": "en_US.UTF-8", "CLAUDE_CONFIG_DIR": "/home/alex/.claude-x"]

  @Test func buildDropsEveryMarkerButKeepsPathHomeAndTheKeepList() {
    let shell = base.merging(pollutedClaudeEnv) { a, _ in a }.merging(claudeKeepList) { a, _ in a }
    let env = LoginShellEnv.build(shellEnv: shell, overrides: ["TALOS_APP_BRIDGE": "1"])
    for k in pollutedClaudeEnv.keys { #expect(env[k] == nil, "\(k) leaked into the launch env") }
    #expect(env["PATH"] == "/usr/bin:/bin")
    #expect(env["HOME"] == "/home/alex")
    #expect(env["LANG"] == "en_US.UTF-8")
    #expect(env["CLAUDE_CONFIG_DIR"] == "/home/alex/.claude-x")
    for (k, v) in claudeKeepList { #expect(env[k] == v, "\(k) dropped") }
    #expect(env["TALOS_APP_BRIDGE"] == "1")
  }

  @Test func theHandOpenedClaudeKeepsDeliberateSettingsButRefusesDeliberateMarkers() {
    let env = ThreadSessions.claudeEnvironment(
      from: ["PATH": "/bin", "CLAUDE_EFFORT": "high", "CLAUDE_CODE_CHILD_SESSION": "1"],
      deliberate: ["CLAUDE_EFFORT": "max", "CLAUDE_CODE_DISABLE_TERMINAL_TITLE": "1", "CLAUDE_CODE_SESSION_ID": "x"])
    #expect(env["CLAUDE_EFFORT"] == "max", "the owner's own setting survives")
    #expect(env["CLAUDE_CODE_DISABLE_TERMINAL_TITLE"] == "1")
    #expect(env["CLAUDE_CODE_CHILD_SESSION"] == nil)
    #expect(env["CLAUDE_CODE_SESSION_ID"] == nil)
  }
}

/// Main's environment is the login shell's plus `desktop.json` `env`, and never a thread session's identity: `install.sh` run from a thread
/// session left TALOS_APP_WORKER_THREAD (with the role and the nonce) in the app's environment, and Main's bridge refused to be the live one.
@Suite("Main's launch env never carries a thread session's identity")
struct MainLaunchEnvTests {
  static let worker: [String: String] = [
    "TALOS_APP_WORKER_THREAD": "talos", "TALOS_SESSION_ROLE": "worker", "TALOS_APP_WORKER_NONCE": "0123abcd",
  ]

  @Test func theLoginEnvAndDesktopJsonEnvAreMergedWithoutTheWorkerIdentity() {
    let shell = ["PATH": "/usr/bin:/bin", "HOME": "/home/alex", "MY_LOGIN_VAR": "1"].merging(Self.worker) { a, _ in a }
    let env = LoginShellEnv.build(shellEnv: shell, overrides: ["PATH": "/opt/bun/bin:/usr/bin:/bin", "TALOS_APP_BRIDGE": "1"])
    for k in Self.worker.keys { #expect(env[k] == nil, "\(k) leaked into Main's env") }
    #expect(env["PATH"] == "/opt/bun/bin:/usr/bin:/bin", "desktop.json env wins over the login env")
    #expect(env["MY_LOGIN_VAR"] == "1" && env["HOME"] == "/home/alex" && env["TALOS_APP_BRIDGE"] == "1")
  }

  /// What a worker launch sets for itself (WorkerSpec): the no-channel state dirs and the claude.ai connectors switch. Main gets none of them from
  /// a leaked environment; `desktop.json` can still set them on purpose, and a state dir that is the owner's own stays.
  @Test func aWorkersChannelSwitchesDoNotReachMain() {
    let shell = [
      "PATH": "/bin", "TELEGRAM_STATE_DIR": "/h/.config/talos/app/workers/_nochannel",
      "IMESSAGE_STATE_DIR": "/h/.config/talos/app/workers/_nochannel", "ENABLE_CLAUDEAI_MCP_SERVERS": "false",
    ]
    let env = LoginShellEnv.build(shellEnv: shell, overrides: [:])
    #expect(env["TELEGRAM_STATE_DIR"] == nil && env["IMESSAGE_STATE_DIR"] == nil && env["ENABLE_CLAUDEAI_MCP_SERVERS"] == nil)
    let own = LoginShellEnv.build(shellEnv: ["TELEGRAM_STATE_DIR": "/h/.claude/channels/telegram", "PATH": "/bin"], overrides: [:])
    #expect(own["TELEGRAM_STATE_DIR"] == "/h/.claude/channels/telegram", "the owner's own state dir stays")
    let set = LoginShellEnv.build(shellEnv: shell, overrides: ["ENABLE_CLAUDEAI_MCP_SERVERS": "true"])
    #expect(set["ENABLE_CLAUDEAI_MCP_SERVERS"] == "true", "desktop.json sets it on purpose")
  }
}
