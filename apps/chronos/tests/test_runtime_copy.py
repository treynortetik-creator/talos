"""install.sh --copy replaces ~/.local/share/chronos only when that folder is provably its own copy (#2218), and uninstall.sh --purge
deletes it only then. Everything runs in a throwaway HOME as a Mac (stand-in uname and plutil) with --no-load, so no launchctl."""
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FOLDERS = ("bin", "lib", "ui", "hooks", "examples")     # what this Chronos ships; a copy an older one made also holds systemd/


def write(path, text="keep me"):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as fh:
        fh.write(text)


def tree(top):
    """Every path under top with its content (a link: where it points), so any change shows."""
    out = {}
    for base, dirs, files in os.walk(top):
        for name in dirs + files:
            p = os.path.join(base, name)
            if os.path.islink(p):
                out[p] = "-> " + os.readlink(p)
            elif os.path.isdir(p):
                out[p] = "dir"
            else:
                with open(p, "rb") as fh:
                    out[p] = fh.read()
    return out


class RuntimeCopy(unittest.TestCase):
    def setUp(self):
        top = os.path.realpath(tempfile.mkdtemp(prefix="chronos-copy-"))
        self.addCleanup(shutil.rmtree, top, True)
        self.home = os.path.join(top, "a home")       # a space, so a path printed or used unquoted shows
        self.rt = os.path.join(self.home, ".local", "share", "chronos")
        self.repo = os.path.join(self.home, "repo")
        os.makedirs(os.path.dirname(self.rt))
        stubs = os.path.join(top, "stubs")
        for name, body in (("uname", "echo Darwin"), ("plutil", "exit 0"), ("launchctl", "exit 99")):
            write(os.path.join(stubs, name), "#!/bin/bash\n" + body + "\n")
            os.chmod(os.path.join(stubs, name), 0o755)
        self.env = dict(os.environ, HOME=self.home, PATH=stubs + os.pathsep + os.environ["PATH"], TALOS_PYTHON=sys.executable,
                        CHRONOS_NO_LAUNCHCTL="1")
        for k in ("CHRONOS_CONFIG", "CHRONOS_LAUNCHAGENTS_DIR"):
            self.env.pop(k, None)

    def install(self, src=ROOT):
        return subprocess.run(["/bin/bash", os.path.join(src, "install.sh"), "--copy", "--no-load", "--workspace",
                               os.path.join(self.home, "ws")], env=self.env, capture_output=True, text=True, timeout=120)

    def install_without_space(self):
        """The installer with every write to a file refused, as on a full disk: it must fail."""
        limited = 'ulimit -f 0; trap "" XFSZ; exec /bin/bash "$@"'
        r = subprocess.run(["/bin/bash", "-c", limited, "x", os.path.join(ROOT, "install.sh"), "--copy", "--no-load"],
                           env=self.env, capture_output=True, text=True, timeout=60)
        self.assertNotEqual(r.returncode, 0, r.stdout)

    def purge(self, src=ROOT):
        return subprocess.run(["/bin/bash", os.path.join(src, "uninstall.sh"), "--purge", "--yes"], env=self.env,
                              capture_output=True, text=True, timeout=60)

    def old_copy(self, at=None):
        """A copy made before install.sh marked its copies: the folders and nothing else."""
        for d in FOLDERS:
            shutil.copytree(os.path.join(ROOT, d), os.path.join(at or self.rt, d), ignore=shutil.ignore_patterns("__pycache__"))

    def assert_same(self, now, before):
        """Names the paths that changed (unittest's own diff of two whole trees takes minutes)."""
        self.assertEqual(sorted(p for p in set(now) | set(before) if now.get(p) != before.get(p))[:5], [])

    def assert_kept(self):
        before = tree(self.home)
        r = self.install()
        self.assert_same(tree(self.home), before)
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        u = self.purge()
        self.assertEqual(u.returncode, 0, u.stderr)
        def files(t):       # the config and state do go: that is what --purge is for
            return {p: v for p, v in t.items() if p.startswith((self.rt, self.repo)) or p == os.path.dirname(self.rt)}
        self.assert_same(files(tree(self.home)), files(before))

    def assert_installed(self):
        r = self.install()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        for d in FOLDERS:
            self.assertTrue(os.path.isdir(os.path.join(self.rt, d)), d)
        self.assertTrue(os.access(os.path.join(self.rt, "bin", "chronos"), os.X_OK))

    def test_a_link_into_a_repo_subfolder_is_kept(self):
        sub = os.path.join(self.repo, "tools", "chronos")
        os.makedirs(os.path.join(self.repo, ".git"))
        write(os.path.join(sub, "bin", "mine"))
        write(os.path.join(sub, "lib", "mine.py"))
        os.symlink(sub, self.rt)
        self.assert_kept()

    def test_a_chronos_someone_unpacked_there_without_git_is_kept(self):
        self.old_copy()
        shutil.copy(os.path.join(ROOT, "install.sh"), self.rt)
        write(os.path.join(self.rt, "bin", "mine"))
        self.assert_kept()

    def test_a_git_worktree_submodule_or_dangling_git_link_is_kept_even_with_our_mark(self):
        self.assert_installed()
        git = os.path.join(self.rt, ".git")
        write(git, "gitdir: /elsewhere\n")
        self.assert_kept()
        os.remove(git)
        os.symlink(os.path.join(self.home, "gone"), git)
        self.assert_kept()

    def test_a_mark_that_is_a_link_or_somebody_elses_file_is_never_written_over(self):
        self.old_copy()
        mark = os.path.join(self.rt, ".chronos-copy")
        write(os.path.join(self.repo, "mine"))
        os.symlink(os.path.join(self.repo, "mine"), mark)
        self.assert_kept()
        os.remove(mark)
        write(mark)
        self.assert_kept()

    def test_a_copy_an_older_installer_made_is_refreshed_and_purged(self):
        self.old_copy()
        write(os.path.join(self.rt, ".DS_Store"), "")
        u = shutil.copytree(self.rt, self.rt + ".again")
        self.assert_installed()
        shutil.rmtree(self.rt)
        os.rename(u, self.rt)
        # If jobs survive in a checkout, reinstalling must not silently restart them.
        cfg = os.path.join(self.home, ".config", "chronos")
        write(os.path.join(cfg, ".git", "HEAD"))
        jobs = os.path.join(cfg, "jobs.json")
        write(jobs, '[{"id":"mine"}]')
        self.assertEqual(self.purge().returncode, 0)
        self.assertFalse(os.path.exists(self.rt))
        with open(jobs) as stream:
            self.assertEqual(stream.read(), '[{"id":"mine"}]')
        self.assertTrue(os.path.isfile(os.path.join(self.home, ".chronos", "timer-removed")))

    def test_a_first_install_that_ran_out_of_space_is_finished_by_the_next_one(self):
        self.install_without_space()
        self.assertEqual(os.listdir(self.rt), [".chronos-copy"])
        self.assertEqual(os.path.getsize(os.path.join(self.rt, ".chronos-copy")), 0)
        self.assert_installed()

    def test_nested_repositories_survive_refresh_and_purge(self):
        self.assert_installed()
        write(os.path.join(self.rt, "lib", "a dir", ".git", "HEAD"))
        self.assert_kept()

    def test_nested_worktree_in_an_older_copy_is_kept(self):
        self.old_copy()
        write(os.path.join(self.rt, "bin", ".git"), "gitdir: /elsewhere\n")
        self.assert_kept()

    def test_an_extra_file_beside_a_marked_copy_outlives_a_refresh_and_a_purge(self):
        self.assert_installed()
        write(os.path.join(self.rt, "bin", "left-over"))
        write(os.path.join(self.rt, "notes.txt"))
        write(os.path.join(self.rt, "mine", "bin", "x"))
        self.assert_installed()
        self.assertFalse(os.path.exists(os.path.join(self.rt, "bin", "left-over")))
        u = self.purge()
        self.assertEqual(u.returncode, 0, u.stderr)
        self.assertEqual(sorted(os.listdir(self.rt)), ["mine", "notes.txt"])
        self.assertTrue(os.path.isfile(os.path.join(self.rt, "mine", "bin", "x")))

    def test_without_the_rule_file_nothing_is_replaced_or_deleted(self):
        self.old_copy()
        src = os.path.join(self.home, "src")
        shutil.copytree(ROOT, src, ignore=shutil.ignore_patterns("__pycache__", "tests", "docs", "runtime-copy.sh"))
        before = tree(self.rt)
        r = self.install(src)
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.purge(src)
        self.assert_same(tree(self.rt), before)


if __name__ == "__main__":
    unittest.main()
