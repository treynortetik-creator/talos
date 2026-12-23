import Foundation
import Testing

@testable import TalosDesktopCore

/// #2051: every reader of the thread folders sees the SDK threads too (the pane lists leave them out: they are the bridge runner's).
@Suite("Dedicated thread folders")
struct DedicatedFoldersTests {
  static let config = Data(
    #"{"default_thread":"general","dedicated":{"enabled":true},"threads":[{"id":"general","kind":"fixed"},{"id":"p","kind":"fixed","session":"dedicated","session_opts":{"cwd":"/home/alex/pane"}},{"id":"s","kind":"fixed","session":"dedicated","runtime":"sdk","session_opts":{"cwd":"/home/alex/sdk"}}]}"#
      .utf8)

  @Test func theFolderListHoldsPaneAndSdkThreads() {
    let s = DedicatedSettings.parse(Self.config)
    #expect(s.sdkThreads["s"] != nil && s.threads["s"] == nil, "an SDK thread is not in the pane list")
    #expect(Set(s.folders) == ["/home/alex/pane", "/home/alex/sdk"])
  }

  @Test func theAgentFolderChecksFenceAnSdkThreadsFolder() {
    let f = AgentFolderSetup.sessionFolders(talosHome: "/home/alex/.talos", agentDir: "/home/alex/agent", configJSON: Self.config, supportDir: "/home/alex/support")
    #expect(f.contains("/home/alex/sdk") && f.contains("/home/alex/pane"))
  }

  /// A reader that lists folders (`cwd`) from `threads.values` alone drops the SDK threads. Each such line must name `sdkThreads` or `.folders` beside
  /// it, or be listed here with the reason it deliberately takes pane threads only (none today).
  static let paneOnlyOnPurpose: [String: String] = [:]

}
