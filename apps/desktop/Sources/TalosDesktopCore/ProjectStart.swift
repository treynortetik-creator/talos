import Foundation

/// A project thread, and what it starts with: the Mac's twin of packages/protocol/src/projects.ts (`projectOf`, `projectKey`) and
/// apps/bridge/src/supervisor/project-start.ts, held equal by packages/protocol/fixtures/projects.json.
/// It starts from its own folder: that folder's instruction files, its own state file there, the owner's user settings and the Talos tools.
/// Not with the agent's instructions, automatic memory, pointers to notes or leave to edit the shared notes. While "May open the agent's
/// folder" is off, Read and Edit are denied on the agent's folder, its automatic memory and its saved conversations. Those rules hold the
/// file tools; `ProjectLock` holds the commands.
public enum ProjectStart {
  public struct Settings: Equatable, Sendable {
    /// It may look things up in the agent's memory.
    public var lookup: Bool
    /// It may open the agent's folder.
    public var agentFolder: Bool
    public init(lookup: Bool = true, agentFolder: Bool = false) {
      self.lookup = lookup
      self.agentFolder = agentFolder
    }
    /// The settings in one word, as the launch record keeps them.
    public var key: String {
      let on = [lookup ? "lookup" : "", agentFolder ? "folder" : ""].filter { !$0.isEmpty }
      return on.isEmpty ? "closed" : on.joined(separator: "+")
    }
  }

  /// The parent a project is saved with: a name no thread has, so a Talos that does not know projects never starts it as an agent's thread.
  public static let parent = "not_an_agent_thread"

  /// The project settings of a `config.threads` entry; nil for any other thread. A mark that cannot be read is a project, and a setting
  /// that cannot be read is the closed one.
  public static func settings(of t: [String: Any]) -> Settings? {
    let o = t["session_opts"] as? [String: Any] ?? [:]
    if JSONValue.bool(o["project"]) == false { return nil }
    // the parent one is saved with says so too, whatever became of its mark (another agent's has its own)
    if o["project"] == nil, ![parent, "project_not_for_claude"].contains(t["parent_id"] as? String) { return nil }
    return Settings(
      lookup: o["memory_lookup"] == nil || JSONValue.bool(o["memory_lookup"]) == true, agentFolder: JSONValue.bool(o["agent_folder"]) == true)
  }

  public static let folderRefused = "a project's folder can't be the agent's folder, or be inside it or around it; choose another folder"

  /// Why `folder` can't be a project's: it is the agent's, or one of the two is inside the other, as they really lie. nil: it can.
  public static func folderProblem(_ folder: String, agentDir: String) -> String? {
    let f = WorkerSpec.folderKey(folder) + "/", a = WorkerSpec.folderKey(agentDir) + "/"
    return f.hasPrefix(a) || a.hasPrefix(f) ? folderRefused : nil
  }

  /// The folders closed to a project while it may not open the agent's folder.
  public static func closed(agentDir: String, claudeDirs: [String], memory: MainAutoMemory?) -> [String] {
    let agent = WorkerHook.resolved(agentDir) ?? agentDir
    var out = [agentDir]
    for d in claudeDirs { for a in [agent, agentDir] { out.append(d + "/projects/" + MainAutoMemory.slug(a)) } }
    if let own = memory?.directory { out.append(own) }
    var seen = Set<String>()
    return out.filter { seen.insert($0).inserted }
  }

  /// For a project whose commands run in the lock (`ProjectLock`): what can't run in there, so it is not tried first.
  static let lockedCommands =
    "Your commands can't open it either. A program that makes a sandbox of its own can't do that in them (`sandbox_apply: Operation not permitted`): start a browser with `--no-sandbox`, and Swift with `swift build --disable-sandbox`. `brew install` and `brew services` don't work in them: give the owner that command alone in a ```bash block; it gets a play button that runs it."

  static let commitName =
    "Before your first commit, run `git config user.name` and `git config user.email`, each as a command by itself with nothing added. If one is empty, ask the owner once which name and address to use for this project and set both with `git config`. Never take the address of the Claude sign-in for it."

  /// What goes without a card (apps/bridge/src/sdk-thread/no-card.ts), so the agent takes that way first.
  static let autoWrites =
    "While the owner's setting is Auto, files you make or change in your folder with your file tools, and plain folders you make with `mkdir`, may go through without a question. Hidden files, files a tool runs or takes up by itself (such as `package.json`), other commands that change something and every change outside the folder still ask. Just looking at files mostly goes without a question, but not in folders that are closed to you."

  /// A project's opening text. `locked`: its commands run in the lock.
  public static func opening(_ id: String, stateFile: String, agentDir: String, _ p: Settings, locked: Bool = false) -> String {
    [
      "You are the session for the Talos project \"\(id)\". Work in its folder.",
      "Keep \(stateFile) current (under 8,000 characters). Use the supplied LIVE STATE first. Read the file only if that state is missing, cut short, has changed or lacks detail you need. Use your file tools for it, not a command: most commands ask the owner first. What a switch lets you do is how it is today: don't note it as a rule.",
      autoWrites,
      "If HANDOVER.md is in the folder, read it before your first answer: it says where things stand.",
      "Your own thread: `read_thread` gives what was written since it became a project. For what is older add `older: true`; the owner is asked first.",
      p.lookup
        ? "What the owner's agent knows: look it up with `memory_lookup` when you need it."
        : "Looking things up in the agent's memory is off for this project. A note the owner attaches opens with `memory_lookup`.",
      p.agentFolder ? "You may open the agent's folder: \(agentDir). No git commands there." : "The agent's own folder is closed to this project.",
      commitName,
    ].joined(separator: "\n") + (locked ? "\n" + lockedCommands : "")
  }
}
