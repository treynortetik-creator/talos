import Foundation

/// What the app reads of bridge.env around a join. The command is the only writer of that file.
public enum JoinUndo {
  static let previousKey = "TALOS_APP_RELAY_URL_PREV"

  /// "Undo join" is offered only while an earlier address is kept: the line is there and is not the single dash that means
  /// "there was none".
  public static func isOffered(bridgeEnv: String?) -> Bool {
    guard let env = bridgeEnv, let v = RelayConfig.envValue(previousKey, in: env) else { return false }
    return v != "-"
  }

  /// The earlier server's host, for the button's own words; nil when there is none to go back to.
  public static func previousHost(bridgeEnv: String?) -> String? {
    guard isOffered(bridgeEnv: bridgeEnv), let env = bridgeEnv, let v = RelayConfig.envValue(previousKey, in: env) else { return nil }
    return RelayOrigin(v).map { $0.host + ($0.port.map { ":\($0)" } ?? "") }
  }
}

extension JoinUndo {
  /// The server this Mac works with now (`TALOS_APP_RELAY_URL`), as `host` or `host:port`.
  public static func currentHost(bridgeEnv: String?) -> String? {
    guard let env = bridgeEnv, let v = RelayConfig.envValue("TALOS_APP_RELAY_URL", in: env) else { return nil }
    return RelayOrigin(v).map { $0.host + ($0.port.map { ":\($0)" } ?? "") }
  }
}
