"""recall_lock.py: one memory search at a time per agent folder. Standard library only (python 3.9).

Searches started together (sub-agents, a job and a session) would each load the embedder and open the index. They take turns on
.index/recall.lock instead (fcntl.flock: macOS and Linux). The wait is bounded: RECALL_LOCK_WAIT seconds, default 20 (0 = do not
wait). When the wait runs out, or the lock file cannot be used (a symlink, not a regular file, a read-only folder), one line goes
to stderr and the search runs WITHOUT the lock: a lock never hangs or fails a search. The file is 0600 and a symlink there is
never followed. The descriptor is not inherited by child processes, so a worker that outlives the search does not keep the lock."""
import errno
import hashlib
import os
import stat
import sys
import time

DEFAULT_WAIT = 20.0


def wait_seconds(num):
    """RECALL_LOCK_WAIT as a number of seconds (num is recall_rank._num: unset, junk or out of range gives the default)."""
    return num("RECALL_LOCK_WAIT", DEFAULT_WAIT, 0.0, 600.0)


def _say(msg):
    try:
        sys.stderr.write("recall: %s\n" % msg)
    except Exception:  # noqa: BLE001
        pass


def _stamps(index_dir):
    """Day-stamp files for the "lock not used" note: beside the lock, then in the state folder (the index folder may be the very
    thing that is read-only)."""
    state = os.environ.get("XDG_STATE_HOME") or os.path.join(os.path.expanduser("~"), ".local", "state")
    tag = hashlib.sha1(os.path.realpath(index_dir).encode("utf-8", "replace")).hexdigest()[:12]
    return [os.path.join(index_dir, "lock-off-note-date"), os.path.join(state, "talos", "recall-lock-note-" + tag)]


def _note_due(index_dir):
    """The "lock not used" note prints at most once a day. When no stamp file can be written the note may repeat, never an error."""
    today = time.strftime("%Y-%m-%d")
    paths = _stamps(index_dir)
    nofollow = getattr(os, "O_NOFOLLOW", 0)
    for path in paths:
        try:
            with os.fdopen(os.open(path, os.O_RDONLY | nofollow), encoding="utf-8", errors="replace") as fh:
                if fh.read(64).strip() == today:
                    return False
        except OSError:
            pass
    for path in paths:
        try:
            os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
            if os.path.islink(path) or (os.path.exists(path) and not os.path.isfile(path)):
                continue  # never write through a link or into something that is not a plain file
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | nofollow, 0o600)
            with os.fdopen(fd, "w") as fh:
                fh.write(today + "\n")
            break
        except OSError:
            continue
    return True


def take(index_dir, wait):
    """-> an open descriptor holding the lock, or None (the search then runs without it, after one note on stderr)."""
    import fcntl
    path = os.path.join(index_dir, "recall.lock")
    fd = None
    cloexec = getattr(os, "O_CLOEXEC", 0)
    try:
        os.makedirs(index_dir, exist_ok=True)
        try:
            fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | cloexec, 0o600)
        except OSError as e:
            if e.errno not in (errno.EACCES, errno.EROFS):
                raise
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | cloexec)    # a read-only folder: an existing file can still be flocked
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise OSError(errno.EINVAL, "not a regular file")
        try:
            os.fchmod(fd, 0o600)
        except OSError:
            pass                                                       # not ours or read-only: the mode is only a courtesy
    except OSError as e:
        if fd is not None:
            os.close(fd)
        if _note_due(index_dir):
            _say("search lock not used (%s); running without it" % ("the lock file is a link" if e.errno == errno.ELOOP else e.strerror or "unusable"))
        return None
    deadline = time.monotonic() + wait
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return fd
        except OSError:
            if time.monotonic() >= deadline:
                os.close(fd)
                _say("another search held the index lock for %gs; running without it" % wait)
                return None
            time.sleep(0.05)


def release(fd):
    if fd is not None:
        try:
            os.close(fd)           # closing the descriptor drops the flock
        except OSError:
            pass
