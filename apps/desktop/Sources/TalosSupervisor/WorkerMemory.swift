import Darwin
import Foundation
import TalosDesktopCore

/// #2115: the thread sessions' part of freeing memory before an update.
extension WorkerManager {
  /// Parks every session with no turn running, the way the idle limit parks one. "No turn" is the restart-on-update rule
  /// (`updateQuiet`: nothing owed or asked of the owner, no draft, no recent key, a silent pane) and no background work. A session
  /// starting, stopping or busy is left alone, and so is one of `except` (it waits for the owner's answer to a card, which only the bridge
  /// knows: `Supervisor.restIdleThreads`). Returns how many were parked.
  @discardableResult
  public func parkIdleForMemory(except: Set<String> = []) -> Int {
    queue.sync {
      guard !stopped, lockFd >= 0 else { return 0 }
      var parked = 0
      for id in rt.keys.sorted() where rt[id]?.entry.state == "live" && !except.contains(id) {
        guard updateQuiet(id), (backgroundWork(id)?.count ?? 1) == 0 else { continue }
        audit("worker_park_for_memory thread=\(id)")
        beginPark(id, reason: "idle")
        parked += 1
      }
      return parked
    }
  }

  /// SIGTERM, by exact pid, to test and build processes a session that is over left behind (`StrayBuilds`). `checkout`: the Talos code
  /// folder, a place such work runs besides the thread's folder and the agent folder. Returns how many were signalled.
  @discardableResult
  public func stopStrayBuilds(
    checkout: String, table: () -> [ProcRow]? = { CutTurnProcs.table(env: false) },
    look: (Int32) -> StrayBuilds.Proc? = { ProcessInspect.snapshot($0).map { .init(argv: $0.argv, cwd: $0.cwd) } },
    startOf: (Int32) -> Int64? = { CutTurnProcs.start($0) }, signal: (Int32) -> Void = { _ = kill($0, SIGTERM) }
  ) -> Int {
    queue.sync {
      guard !stopped, lockFd >= 0, let rows = table() else { return 0 }
      let settings = readSettings().settings
      let ids = (try? FileManager.default.contentsOfDirectory(atPath: options.talosHome + "/workers")) ?? []
      var sent = 0
      for id in ids.sorted() {
        if let r = rt[id], r.pgid > 0 || r.adoptPending || WorkersFile.liveStates.contains(r.entry.state) { continue }
        guard let snapshot = CutTurnGroups.load(groupsPath(id)) else { continue }
        let folder = settings?.threads[id]?.cwd ?? settings?.sdkThreads[id]?.cwd
        // the home folder and the root are too wide to say anything about who a process belongs to
        let tooWide: Set<String> = ["/", Supervisor.realPath(options.home) ?? options.home]
        let roots = [folder, options.agentDir, checkout].compactMap { $0.flatMap { Supervisor.realPath($0) } }.filter { !tooWide.contains($0) }
        for one in StrayBuilds.targets(
          snapshot: snapshot, rows: rows, roots: roots, selfPid: getpid(), selfPgid: getpgrp(), look: look)
        where startOf(one.pid) == one.startUs {
          audit("stray_build_stopped thread=\(id) pid=\(one.pid)")
          signal(one.pid)
          sent += 1
        }
      }
      return sent
    }
  }
}
