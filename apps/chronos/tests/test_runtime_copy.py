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

    def mark_file(self):
        """A mark as install.sh writes it, from a real install into another HOME (once per test)."""
        other = os.path.join(os.path.dirname(self.home), "other")
        mark = os.path.join(other, ".local", "share", "chronos", ".chronos-copy")
        if not os.path.exists(mark):
            subprocess.run(["/bin/bash", os.path.join(ROOT, "install.sh"), "--copy", "--no-load"], env=dict(self.env, HOME=other),
                           check=True, capture_output=True, timeout=120)
        return mark

    def assert_same(self, now, before):
        """Names the paths that changed (unittest's own diff of two whole trees takes minutes)."""
        self.assertEqual(sorted(p for p in set(now) | set(before) if now.get(p) != before.get(p))[:5], [])

    def assert_kept(self, says):
        """Neither the installer nor --purge touches one byte, and both say what is there."""
        before = tree(self.home)
        r = self.install()
        self.assert_same(tree(self.home), before)
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn(says, r.stderr)
        self.assertIn("Nothing was changed", r.stderr)
        self.assertIn("mv ", r.stderr)
        u = self.purge()
        self.assertEqual(u.returncode, 0, u.stderr)
        def files(t):       # the config and state do go: that is what --purge is for
            return {p: v for p, v in t.items() if p.startswith((self.rt, self.repo)) or p == os.path.dirname(self.rt)}
        self.assert_same(files(tree(self.home)), files(before))
        self.assertIn("kept " + self.rt, u.stdout)
        return r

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
        self.assert_kept("is a link to " + sub)

    def test_a_link_is_kept_even_when_it_points_at_a_real_copy_or_at_nothing(self):
        self.old_copy(os.path.join(self.repo, "copy"))
        os.symlink(os.path.join(self.repo, "copy"), self.rt)
        self.assert_kept("is a link to")
        os.remove(self.rt)
        os.symlink(os.path.join(self.home, "gone"), self.rt)
        self.assert_kept("is a link to")

    def test_a_plain_folder_that_is_not_chronos_is_kept(self):
        write(os.path.join(self.rt, "bin", "mine"))
        write(os.path.join(self.rt, "ui", "mine.html"))
        r = self.assert_kept("not a copy this installer made")
        self.assertIn("bin", r.stderr)

    def test_a_plain_folder_without_any_of_our_folder_names_is_kept(self):
        write(os.path.join(self.rt, "notes.txt"))
        r = self.assert_kept("not a copy this installer made")
        self.assertIn("notes.txt", r.stderr)

    def test_a_chronos_someone_unpacked_there_without_git_is_kept(self):
        self.old_copy()
        shutil.copy(os.path.join(ROOT, "install.sh"), self.rt)
        write(os.path.join(self.rt, "bin", "mine"))
        self.assert_kept("not a copy this installer made")

    def test_a_linked_parent_that_leads_into_a_checkouts_apps_folder_is_kept(self):
        share = os.path.dirname(self.rt)
        apps = os.path.join(self.repo, "apps")
        shutil.copytree(ROOT, os.path.join(apps, "chronos"), ignore=shutil.ignore_patterns("__pycache__", "tests", "docs"))
        write(os.path.join(apps, "chronos", "bin", "mine"))
        os.rmdir(share)
        os.symlink(apps, share)
        self.assert_kept("not a copy this installer made")

    def test_a_git_worktree_submodule_or_dangling_git_link_is_kept_even_with_our_mark(self):
        self.assert_installed()
        git = os.path.join(self.rt, ".git")
        write(git, "gitdir: /elsewhere\n")
        r = self.install()
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assert_kept("git checkout")
        os.remove(git)
        os.symlink(os.path.join(self.home, "gone"), git)
        self.assert_kept("git checkout")

    def test_a_folder_of_ours_that_was_swapped_for_a_link_is_kept(self):
        self.assert_installed()
        write(os.path.join(self.repo, "bin", "mine"))
        shutil.rmtree(os.path.join(self.rt, "bin"))
        os.symlink(os.path.join(self.repo, "bin"), os.path.join(self.rt, "bin"))
        self.assert_kept("not a copy this installer made")

    def test_a_mark_that_is_a_link_or_somebody_elses_file_is_never_written_over(self):
        self.old_copy()
        mark = os.path.join(self.rt, ".chronos-copy")
        write(os.path.join(self.repo, "mine"))
        os.symlink(os.path.join(self.repo, "mine"), mark)
        self.assert_kept("not a copy this installer made")
        os.remove(mark)
        write(mark)
        self.assert_kept("not a copy this installer made")

    def test_a_file_at_the_path_is_kept(self):
        write(self.rt)
        self.assert_kept("is a file")

    def test_the_mv_command_it_prints_works_and_then_the_install_does(self):
        write(os.path.join(self.rt, "bin", "mine"))
        r = self.install()
        cmd = r.stderr.split("(for example: ")[1].split(")")[0]
        subprocess.run(["/bin/bash", "-c", cmd], check=True, env=self.env)
        self.assertTrue(os.path.isfile(os.path.join(self.rt + ".mine", "bin", "mine")))
        self.assert_installed()

    def test_a_first_install_a_refresh_and_a_purge_still_work(self):
        self.assert_installed()
        write(os.path.join(self.rt, "bin", "left-over"))
        self.assert_installed()
        self.assertFalse(os.path.exists(os.path.join(self.rt, "bin", "left-over")))
        self.assertEqual(self.purge().returncode, 0)
        self.assertFalse(os.path.exists(self.rt))

    def test_a_copy_with_the_old_systemd_folder_is_refreshed_and_the_folder_cleared(self):
        self.old_copy()
        write(os.path.join(self.rt, "systemd", "chronos-tick.timer"), "[Timer]\n")      # an older Chronos copied it; this one has none
        self.assert_installed()
        self.assertFalse(os.path.exists(os.path.join(self.rt, "systemd")))
        self.assertEqual(self.purge().returncode, 0)
        self.assertFalse(os.path.exists(self.rt))

    def test_an_empty_folder_is_used(self):
        os.makedirs(self.rt)
        write(os.path.join(self.rt, ".DS_Store"), "")
        self.assert_installed()

    def test_a_copy_an_older_installer_made_is_refreshed_and_purged(self):
        self.old_copy()
        write(os.path.join(self.rt, ".DS_Store"), "")
        u = shutil.copytree(self.rt, self.rt + ".again")
        self.assert_installed()
        shutil.rmtree(self.rt)
        os.rename(u, self.rt)
        self.assertEqual(self.purge().returncode, 0)
        self.assertFalse(os.path.exists(self.rt))

    def test_a_copy_that_was_cut_short_is_finished_by_the_next_install(self):
        src = os.path.join(self.home, "half")
        shutil.copytree(ROOT, src, ignore=shutil.ignore_patterns("__pycache__", "tests", "docs"))
        shutil.rmtree(os.path.join(src, "ui"))              # the copy stops here
        self.assertNotEqual(self.install(src).returncode, 0)
        self.assertFalse(os.path.exists(os.path.join(self.rt, "ui")))
        self.assert_installed()

    def test_a_first_install_that_ran_out_of_space_is_finished_by_the_next_one(self):
        self.install_without_space()
        self.assertEqual(os.listdir(self.rt), [".chronos-copy"])
        self.assertEqual(os.path.getsize(os.path.join(self.rt, ".chronos-copy")), 0)
        self.assert_installed()

    def test_a_mark_cut_short_anywhere_is_ours_and_is_made_whole(self):
        self.assert_installed()
        mark = os.path.join(self.rt, ".chronos-copy")
        with open(mark) as fh:
            whole = fh.read()
        for cut in ("", whole[:1], whole[:30], whole[:-1]):
            with self.subTest(cut=cut):
                shutil.rmtree(os.path.join(self.rt, "bin"))      # the refresh that was cut had removed it already
                write(mark, cut)
                self.assert_installed()
                if cut != whole[:-1]:                            # all its words are there: as good as whole, so it is not written again
                    with open(mark) as fh:
                        self.assertEqual(fh.read(), whole)

    def test_a_cut_mark_does_not_vouch_for_other_files_or_other_words(self):
        mark = os.path.join(self.rt, ".chronos-copy")
        write(mark, "")
        write(os.path.join(self.rt, "notes.txt"))
        self.assert_kept("not a copy this installer made")
        os.remove(os.path.join(self.rt, "notes.txt"))
        for other in ("\n", "Made by\n", "made by", "Made by me"):
            with self.subTest(other=other):
                write(mark, other)
                self.assert_kept("not a copy this installer made")

    def test_a_refresh_without_space_does_not_empty_a_good_mark(self):
        self.assert_installed()
        mark = os.path.join(self.rt, ".chronos-copy")
        with open(mark) as fh:
            whole = fh.read()
        self.install_without_space()
        with open(mark) as fh:
            self.assertEqual(fh.read(), whole)
        self.assert_installed()

    def test_a_git_checkout_inside_any_copied_folder_is_kept_marked_or_not(self):
        kinds = ("folder", "file", "dangling link")
        for n, d in enumerate(FOLDERS):   # every folder, with each kind of .git, mark and depth taken in turn
            for m, marked in enumerate((True, False)):
                for deep in ("", os.path.join("a dir", "sub"))[n % 2:][:1]:
                    for kind in (kinds[(n + m) % 3],):
                        with self.subTest(marked=marked, folder=d, deep=deep, kind=kind):
                            shutil.rmtree(self.rt, True)
                            for f in ("bin/chronos", "bin/chronos-tick.sh", "lib/chronoslib.py"):   # what tells an older copy
                                write(os.path.join(self.rt, f))
                            if marked:
                                shutil.copy(self.mark_file(), os.path.join(self.rt, ".chronos-copy"))
                            at = os.path.join(self.rt, d, deep)
                            write(os.path.join(at, "mine"))
                            git = os.path.join(at, ".git")
                            if kind == "folder":
                                write(os.path.join(git, "HEAD"), "ref: refs/heads/main\n")
                            elif kind == "file":
                                write(git, "gitdir: /elsewhere\n")
                            else:
                                os.symlink(os.path.join(self.home, "gone"), git)
                            self.assert_kept("has a git checkout in it (" + d)

    @unittest.skipIf(os.geteuid() == 0, "root reads every folder")
    def test_a_folder_inside_that_cannot_be_read_is_kept(self):
        self.assert_installed()
        shut = os.path.join(self.rt, "bin", "shut")
        os.makedirs(shut)
        os.chmod(shut, 0)
        self.addCleanup(os.chmod, shut, 0o700)
        self.assert_kept("cannot be read")

    def test_an_extra_file_beside_a_marked_copy_outlives_a_refresh_and_a_purge(self):
        self.assert_installed()
        write(os.path.join(self.rt, "notes.txt"))
        write(os.path.join(self.rt, "mine", "bin", "x"))
        self.assert_installed()
        u = self.purge()
        self.assertEqual(u.returncode, 0, u.stderr)
        self.assertEqual(sorted(os.listdir(self.rt)), ["mine", "notes.txt"])
        self.assertTrue(os.path.isfile(os.path.join(self.rt, "mine", "bin", "x")))
        self.assertIn("kept " + self.rt, u.stdout)

    def test_without_the_rule_file_nothing_is_replaced_or_deleted(self):
        self.old_copy()
        src = os.path.join(self.home, "src")
        shutil.copytree(ROOT, src, ignore=shutil.ignore_patterns("__pycache__", "tests", "docs", "runtime-copy.sh"))
        before = tree(self.rt)
        r = self.install(src)
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("runtime-copy.sh is missing", r.stderr)
        self.assertIn("kept " + self.rt, self.purge(src).stdout)
        self.assert_same(tree(self.rt), before)


if __name__ == "__main__":
    unittest.main()
