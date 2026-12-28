import Foundation

/// A person's own press on one row of the page's Settings, for the seven rows that need one (`MacSettingKey.needsPress`). Apart from
/// `HumanActivation`, which `run_witness` spends: a settings press never vouches for a Run, and a Run's click never changes a setting.
///
/// Two proofs have to meet, and the page can make neither:
/// 1. `reached`: the window's own `sendEvent` saw a person's mouse release, or Return or Space, aimed at the page while the window was key;
/// 2. `pressed`: the app's script in the page (`ProtectedInputScript`, a world page code cannot reach) saw that press begin and end on the
///    row marked with this key.
/// One event makes at most one press, and one press is spent by one set, whatever the answer to it.
///
/// The limit: the page chooses what it marks. A server that was taken over can put a mark under something else the person presses.
public struct SettingsPress: Sendable {
  private var event: Double?
  private var press: (key: String, at: Double)?

  public init() {}

  /// A new press starts, whoever made it: what came before it is over.
  public mutating func began() {
    event = nil
    press = nil
  }

  /// A person's release or key was delivered to the page.
  public mutating func reached(at now: Double) { event = now }

  /// The person let the key of that press go. Space presses a button only now, so its time counts from here, as a click's does. It makes no press
  /// by itself: without one that began and is still unused, this is nothing.
  public mutating func released(at now: Double) { if event != nil { event = now } }

  /// The script saw it land on the row of `key`. Without an event of a person that nothing has used yet, this is nothing.
  public mutating func pressed(_ key: MacSettingKey) { pressed(id: key.rawValue) }
  /// The same for a button of the page that opens one of the app's own rows.
  public mutating func pressed(_ row: MacSettingsNativeRow) { pressed(id: row.rawValue) }
  private mutating func pressed(id: String) {
    press = event.map { (id, $0) }
    event = nil
  }

  /// Spends the press: true when it was on the row of `key` and no more than `seconds` ago.
  public mutating func take(_ key: MacSettingKey, now: Double, within seconds: Double = PaneRun.clickSeconds) -> Bool {
    take(id: key.rawValue, now: now, within: seconds)
  }
  public mutating func take(_ row: MacSettingsNativeRow, now: Double) -> Bool { take(id: row.rawValue, now: now, within: PaneRun.clickSeconds) }
  private mutating func take(id: String, now: Double, within seconds: Double) -> Bool {
    defer { press = nil }
    guard let press, press.key == id, now >= press.at else { return false }
    return now - press.at <= seconds
  }
}
