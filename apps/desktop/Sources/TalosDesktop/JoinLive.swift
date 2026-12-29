import AppKit
import Foundation
import TalosDesktopCore
import TalosSupervisor

/// The Join a server screen's wiring to the app: the same `talos-app` the other calls run (found the same way, with the login
/// environment the `ClaudeEnvScrub` already cleaned), the address Mac settings keeps, and the app's log.
@MainActor
enum JoinLive {
  /// Where the Talos home is, as the command sees it: worked out from the environment the command is given (desktop.json's own
  /// settings over the login shell's), which can differ from the app's own. Until the first look it is the app's own guess.
  @MainActor
  final class Home {
    private(set) var path: String?
    func set(from env: [String: String]) {
      path = PathUtil.expandTilde(TalosHomeChange.home(configEnv: [:], processEnv: env, userHome: NSHomeDirectory()), home: NSHomeDirectory())
    }
  }

  /// `configureWeb(relayUrl, env)`: loads the Talos window from the new address. The app's own window by default; a test passes a spy.
  static func deps(
    model: SupervisorController,
    connectAfterDismissal: Bool = false,
    configureWeb: (@MainActor (_ relayUrl: String, _ env: [String: String]) -> Void)? = nil
  ) -> JoinServerModel.Deps {
    // Settings (no closure given): a relay added after setup also re-reads whether the window's device is pinned, and the window connects to it
    let configureWeb = configureWeb ?? { @MainActor url, env in
      WebController.shared.configure(relayUrl: url, configEnv: env)
      WebController.shared.refreshDevicePinned()
      if !connectAfterDismissal { OwnServerHost.shared.connect(model: model) }
    }
    let home = Home()
    // the look at the command's environment takes a login shell: off the main thread, and the undo offer follows when it is in
    Task.detached {
      let config = await MainActor.run { model.configNow }
      guard let r = TalosAppCLI.resolve(config: config) else { return }
      await MainActor.run { home.set(from: r.env) }
    }
    return JoinServerModel.Deps(
      join: { plan, replace in
        let config = await MainActor.run { model.configNow }
        return await Task.detached {
          guard let r = TalosAppCLI.resolve(config: config) else { return notFound(plan.host) }
          await MainActor.run { home.set(from: r.env) }
          return JoinRunner.join(command: r.command, env: r.env, plan: plan, replace: replace)
        }.value
      },
      undo: {
        let config = await MainActor.run { model.configNow }
        return await Task.detached {
          guard let r = TalosAppCLI.resolve(config: config) else { return notFound("the earlier server") }
          await MainActor.run { home.set(from: r.env) }
          return JoinRunner.undo(command: r.command, env: r.env)
        }.value
      },
      discard: {
        let config = await MainActor.run { model.configNow }
        return await Task.detached {
          guard let r = TalosAppCLI.resolve(config: config) else { return notFound("this Mac's server") }
          await MainActor.run { home.set(from: r.env) }
          return JoinRunner.discard(command: r.command, env: r.env)
        }.value
      },
      addressChanged: {
        // "auto" is the address read from bridge.env, which the command is the only writer of: nothing here can name a server the
        // command did not save, and a quit before the command finished still finds the right one at the next launch
        model.saveSetting { $0.relayUrl = "auto" }
        configureWeb("auto", model.configNow.env)
      },
      bridgeEnv: { bridgeEnv(model.configNow, home: home.path) },
      copy: { text in
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
      },
      log: { DesktopLog.join($0) },
      scrubPasteboard: { scrub(.general, secrets: $0) },
      hostedMainRunning: { model.status.mainRuntime == .sdk && model.status.sdkMainUp },
      clipboardHasText: { offersText(.general) }, draftWindow: WebController.shared)
  }

  /// Asks only which kinds of thing the pasteboard holds, never for its content.
  static func offersText(_ pb: NSPasteboard) -> Bool { pb.availableType(from: [.string]) != nil }

  nonisolated static func notFound(_ host: String) -> JoinRun {
    JoinRun(outcome: .cannotRun, details: "Join \(host)\nThe talos-app command was not found.")
  }

  /// bridge.env of the Talos home the command uses: `home` once it is known, else desktop.json's own setting, the app's, the default.
  static func bridgeEnv(_ config: DesktopConfig, home: String?) -> String? {
    let dir =
      home
      ?? PathUtil.expandTilde(
        TalosHomeChange.home(configEnv: config.env, processEnv: ProcessInfo.processInfo.environment, userHome: NSHomeDirectory()),
        home: NSHomeDirectory())
    return try? String(contentsOfFile: dir + "/bridge.env", encoding: .utf8)
  }

  /// Clears the pasteboard when it still holds the invite that was just used (it was pasted from there). Anything else on it is left.
  static func scrub(_ pb: NSPasteboard, secrets: [String]) {
    guard let text = pb.string(forType: .string), secrets.contains(where: { $0.count >= 8 && text.contains($0) }) else { return }
    pb.clearContents()
  }
}
