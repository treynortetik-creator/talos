import TalosDesktopCore

extension WebController {
  static let notSaved = "Talos couldn\u{2019}t save the file. Try again, or choose another folder. \(PlainFailure.whereLine)"
}

extension WebController.RevokeOutcome {
  /// A disconnect that did not work. `cause` goes to the log. "Nothing was deleted" is said only where no revoke was sent.
  static func couldNot(_ cause: String, nothingDeleted: Bool = false) -> Self {
    PlainFailure.log("disconnect", cause)
    return Self(kind: .failed, note: "Talos couldn\u{2019}t disconnect this Mac. Try again." + (nothingDeleted ? " Nothing was deleted." : "") + " \(PlainFailure.whereLine)")
  }

  /// Whether one of several revokes worked; the cause of one that did not goes to the log (the sentence only counts them).
  static func revokedOne(_ out: TalosAppCLI.Output?) -> Bool {
    if out?.status == 0 { return true }
    PlainFailure.log("disconnect", out.map { "revoke exit \($0.status): \(PlainFailure.lastLine($0.text))" } ?? "talos-app gave no answer to the revoke")
    return false
  }
}
