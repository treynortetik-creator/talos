import CFNetwork
import Foundation

/// The proxy set in the Mac's network settings, for the downloads other programs make for Talos: git, curl, pnpm and bun read it from
/// their environment only (#2506). Asked at each download and never put in the environment the agent starts with: a laptop leaves the
/// office, a running agent would keep the office's proxy. The bridge reads the setting itself, at each connection (mac-network.ts).
public enum MacProxy {
  /// Set beside the proxy this app put in an environment, to the same address (the scripts know it too: auto-update-apply.sh, _talos_py.sh).
  /// A proxy somebody named has no such mark, and is never left out.
  static let mark = "TALOS_MAC_PROXY"

  /// `env` with the Mac's proxy. A proxy the environment already names stays.
  public static func adding(to env: [String: String], settings: [String: Any]? = current()) -> [String: String] {
    if ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"].contains(where: { !(env[$0] ?? "").isEmpty }) { return env }
    guard let s = settings, (s["HTTPSEnable"] as? Int) == 1, let host = s["HTTPSProxy"] as? String, !host.isEmpty else { return env }
    let port = (s["HTTPSPort"] as? Int) ?? 80
    let url = "http://" + (host.contains(":") ? "[\(host)]" : host) + ":\(port)"
    guard (1...65535).contains(port), URLComponents(string: url)?.host != nil else { return env }
    // curl knows a domain as `.example.com`; an entry it can't read (a range, another pattern) is left out
    let except = ((s["ExceptionsList"] as? [String]) ?? []).map { $0.hasPrefix("*.") ? String($0.dropFirst()) : $0 }
      .filter { !$0.isEmpty && $0.rangeOfCharacter(from: CharacterSet(charactersIn: "*/, \t\n")) == nil }
    let named = [env["no_proxy"], env["NO_PROXY"]].compactMap { $0 }.first { !$0.isEmpty }
    let no = ((named.map { [$0] } ?? []) + ["localhost", "127.0.0.1"] + except).joined(separator: ",")
    return env.merging(["HTTPS_PROXY": url, "NO_PROXY": no, "no_proxy": no, mark: url]) { _, new in new }
  }

  /// A download with `env`; one that fails with the proxy `adding` put there runs once more without it (the proxy may want a password, or
  /// be out of reach, where a direct connection works). Both fail: the first answer, which names what the network said.
  static func eitherWay(_ env: [String: String], _ run: ([String: String]) -> RunResult) -> RunResult {
    let first = run(env)
    guard !first.ok, let url = env[mark], env["HTTPS_PROXY"] == url else { return first }
    let direct = run(env.filter { $0.key != mark && $0.key != "HTTPS_PROXY" })
    return direct.ok ? direct : first
  }

  /// What stopped a download when the company's network did (from what curl or git said, and the proxy's own answer when curl gave it),
  /// and what to ask its IT team; nil for anything else.
  static func blocked(_ said: String, proxyAnswer: String = "", address: String) -> String? {
    let host = URLComponents(string: address)?.host ?? address
    let s = said.lowercased()
    func ask(_ why: String, _ please: String) -> String { "\(why) Ask your IT team: \"\(please)\" Then press Retry. Nothing was kept." }
    // git's two ways to name the proxy's answer, by the version of its curl
    func proxySaid(_ code: String) -> Bool {
      proxyAnswer == code || s.contains("connect tunnel failed, response \(code)") || s.contains("http code \(code) from proxy")
    }
    if proxySaid("407") {
      return ask("Your network asks for a password that Talos can't give.", "Please let this Mac reach \(host) without a proxy password.")
    }
    if proxySaid("403") {
      return ask("Your network does not let Talos download what it needs.", "Please let this Mac reach \(host) on port 443.")
    }
    if s.contains("certificate problem") || s.contains("certificate verify failed") {
      return ask(
        "Something on your network opens secure connections, and this Mac doesn't trust it.",
        "Please leave connections to \(host) unopened, or install your certificate on this Mac.")
    }
    return nil
  }

  public static func current() -> [String: Any]? {
    CFNetworkCopySystemProxySettings()?.takeRetainedValue() as? [String: Any]
  }
}
