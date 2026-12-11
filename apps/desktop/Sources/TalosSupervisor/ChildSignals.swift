import Foundation

/// posix_spawn hands the child the caller's signal mask and its ignored signals. A child that inherits an ignored or blocked SIGTERM
/// or SIGALRM can't be stopped by `kill` and never sees its own `alarm` fire (#1349). Every raw posix_spawn in the app goes through
/// here, so each child starts with an empty mask and every signal at its default. (Foundation.Process already resets both.)
public enum ChildSignals {
  /// Sets `attr`'s flags to `flags` plus the two that reset the child's signal state, and fills in the empty mask and the full default set.
  static func configure(_ attr: inout posix_spawnattr_t?, flags: Int32) {
    posix_spawnattr_setflags(&attr, Int16(flags | POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF))
    var none = sigset_t()
    sigemptyset(&none)
    posix_spawnattr_setsigmask(&attr, &none)
    var all = sigset_t()
    sigfillset(&all)
    posix_spawnattr_setsigdefault(&attr, &all)
  }
}
