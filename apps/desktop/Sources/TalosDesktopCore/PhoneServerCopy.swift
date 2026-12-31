import Foundation

/// Where a person can set up a Talos server of their own, for their phone. The words are the page's (PhoneServerPage.swift).
public enum PhoneHost: String, CaseIterable, Sendable {
  case railway, render, mac

  /// The Talos template at Railway (docs/server-templates.md). Railway fills in a variable that the address names.
  public static let railwayTemplate = "https://railway.com/new/template/ENE7Qn"

  /// What the host's button opens. Railway gets the code with it; Render asks for it.
  public func page(code: String?) -> URL? {
    switch self {
    case .mac: return nil
    case .railway: return code.flatMap { URL(string: "\(Self.railwayTemplate)?JOIN_CODE=\($0)") }
    case .render: return URL(string: "https://render.com/deploy?repo=https://github.com/treynortetik-creator/talos")
    }
  }

  public var name: String {
    switch self {
    case .mac: return "This Mac"
    case .railway: return "Railway"
    case .render: return "Render"
    }
  }
  public var price: String {
    switch self {
    case .mac: return "Free personal plan"
    case .railway: return "About $5 a month"
    case .render: return "About $8 a month"
    }
  }
  public var minutes: String {
    switch self {
    case .mac: return "With Tailscale"
    case .railway: return "About 8 minutes"
    case .render: return "About 10 minutes"
    }
  }
  /// What to choose on the host's page. JOIN_CODE is what the field is called there.
  public var choose: String {
    switch self {
    case .mac: return ""
    case .railway: return "First choose the Hobby plan at railway.com/workspace/plans. Your phone may lose access when the 30-day free trial ends. If JOIN_CODE is blank, paste your code. Then press Deploy."
    case .render: return "Sign in and add a card. Type any name, paste the code where it says JOIN_CODE, then press the button at the bottom."
    }
  }
  public var addressEnd: String {
    switch self {
    case .mac: return ""
    case .railway: return "up.railway.app"
    case .render: return "onrender.com"
    }
  }
}

public enum PhoneServerCopy {
  public static let windowTitle = "Your phone"
  public static let title = "Use Talos on your phone"
  public static let button = "Use Talos on your phone\u{2026}"
  public static let intro = "Choose where to run Talos. If you switch later, you’ll need to connect your phone again."
  public static let invite = "Got an invite?"
  public static let pasteInvite = "Paste it"
  public static let macNote = "If you use this Mac, keep it on and awake. Setup takes about 10 minutes."
  public static let notNow = "Not now"

  public static func stepsTitle(_ h: PhoneHost) -> String { "Your server at \(h.name)" }
  public static let step1 = "Copy your code"
  public static func step1Body(_ h: PhoneHost) -> String { "\(h.name) asks for it in the next step. It lets only this Mac in." }
  public static let copyCode = "Copy code"
  public static let copied = "Copied"
  public static let newCode = "New code"
  public static func step2(_ h: PhoneHost) -> String { "Set it up at \(h.name)" }
  public static func open(_ h: PhoneHost) -> String { h == .railway ? "Deploy on Railway" : "Open \(h.name)" }
  /// After a new code: the server already made there still has the old one.
  public static let codeInServer = "Already made a server? Press Copy code. At Railway, open talos, then Variables, JOIN_CODE. Paste the code, then press Deploy."
  public static let step3 = "Paste the server\u{2019}s address"
  public static func step3Body(_ h: PhoneHost) -> String {
    if h == .railway { return "At Railway: talos, Settings, Networking. It ends in \(h.addressEnd)." }
    return "\(h.name) shows it when the server is running. It ends in \(h.addressEnd)."
  }
  /// The other way at Railway: `talos-app own-server railway` does the steps. What it says while it works is the command's own.
  public static let agent = "Or let your agent do it. The server costs about $5 a month; you sign in and pick the plan yourself."
  public static let agentButton = "Let your agent do it"
  public static let agentStarts = "Your agent is starting\u{2026}"
  public static let agentKeepOpen = "This takes about 5 minutes. You can stop it and go on later."
  public static let agentStop = "Stop"
  public static let agentFailed = "That didn\u{2019}t work. Try again; Talos goes on where it was."
  public static let addressHint = "Address"
  public static let connect = "Connect"

  public static let checking = "Checking the server and moving everything over\u{2026}"
  public static let connecting = "Everything moved. Connecting this Mac\u{2026}"
  public static let keepOpen = "This can take a minute or two."
  public static let codeTitle = "Your phone can connect now"
  public static let done = "Your phone is connected"
  public static let doneBody = "Your threads, messages and schedules are on it too."
  /// Railway's button makes a server without the switch; the agent turns it on.
  public static let updates = "To keep your server up to date, open talos at Railway, then Settings, Source, Configure Auto Updates."
  public static let doneButton = "Done"
  public static let another = "Connect another phone"
  public static let noCode = "Talos couldn\u{2019}t make a code. Quit and open Talos, then try again."
  public static let unfinished = "An earlier change of server didn\u{2019}t finish. Clear it on the invite page, then come back."
  public static let clear = "Open the invite page"
}
