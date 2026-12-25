#!/usr/bin/env python3
"""The pre-tool guard's git and rm rules on the forms agents write every day: `git -C <folder> ...`, flags apart or after another
argument; and an ordinary push followed by another command that has a -f of its own. The real hook, fed the JSON Claude Code writes.
Run: python3 kit/scripts/tests/test_pre_tool_guard_git_forms.py"""
import json
import os
import resource
import shutil
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor

HOOK = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "hooks", "pre-tool-guard.py")


class GitForms(unittest.TestCase):
    def setUp(self):
        self.box = tempfile.mkdtemp(prefix="ptg-")
        self.addCleanup(shutil.rmtree, self.box, True)

    def verdict(self, command, unattended=False, **kw):
        env = {"PATH": os.environ["PATH"], "HOME": self.box, "PYTHONDONTWRITEBYTECODE": "1"}
        if unattended:
            env["CHRONOS_RUN"] = "1"
        call = {"tool_name": "Bash", "tool_input": {"command": command}, "cwd": self.box}
        return subprocess.run([sys.executable, HOOK], input=json.dumps(call), text=True, capture_output=True, env=env, timeout=120, **kw).returncode

    def check(self, want, commands, **kw):
        with ThreadPoolExecutor(4) as pool:                       # each verdict is its own process
            got = dict(zip(commands, pool.map(lambda c: self.verdict(c, **kw), commands)))
        self.assertEqual({c: v for c, v in got.items() if v != want}, {})

    def test_the_forms_already_refused(self):
        self.check(2, ["git reset --hard", "git push -f origin main", "git push origin main --force-with-lease", "git clean -fd", "git add -A", "git add .", "rm -rf d"])

    def test_git_with_a_folder_or_an_option_first(self):
        self.check(2, ["git -C repo reset --hard origin/main", 'git -C "my repo" reset --hard', "git -C repo clean -fd", "git -C repo push --force origin x",
                       "git -C repo add -A", "git -C repo add .", "git -c core.pager=cat reset --hard", "git --no-pager reset --hard",
                       "cd x && git --git-dir=.git --work-tree . reset --hard"])

    def test_flags_apart_or_after_another_argument(self):
        self.check(2, ["git reset -q --hard", "git reset HEAD~1 --hard", "git clean -d -f", "git clean --force -d", "git push -uf origin x",
                       "git push \\\n  --force origin x", "git add -v .", "git add -- .", "git add ./", "rm -f -r d", "rm -v -rf d"])

    def test_an_ordinary_push_before_another_command(self):
        self.check(0, ["git push origin feat\nrm -f /tmp/build.lock", "git push origin feat\ntest -f out.log && echo ok", "git push origin fix-f"])

    def test_the_same_in_a_scheduled_run(self):
        self.check(0, ["git push origin feat\nrm -f /tmp/build.lock"], unattended=True)

    def test_everyday_commands_still_pass(self):
        self.check(0, ["git -C repo status", "git -C repo push origin feat", "git -C repo add wiki/me.md .learnings", "git reset HEAD notes.md", "git reset --soft HEAD~1",
                       "git clean -n", "git push --follow-tags", "git log --grep reset -- hard.md", "git -C repo log -1", "rm -f a.md b.md", "rm -f -v notes-r.md",
                       "git add -p src", "git commit -m x && git push", "git add .gitignore"])

    def test_a_bare_verb_never_reads_the_next_line(self):
        nexts = ["git push\nrm -f /tmp/build.lock", "git commit -m x && git push\nrm -f a.lock", "git -C repo push\nrm -f a.lock", "git clean\nrm -f a.lock",
                 "git reset\ngit log --hard", "git add\nls -A", "git add\nls .", "git push \nrm -f a.lock", "git push\r\nrm -f a.lock", "git push; rm -f a.lock",
                 "git push && rm -f a.lock", "git push || rm -f a", "git push | tail -f", "git push & rm -f a", "(git push) && rm -f a", "git push # not -f",
                 "git push origin 'a\nb'\nrm -f a.lock", "git -C repo\nreset --hard", "rm a.md\nls -r", "git push origin feat 2>&1\nrm -f a.lock"]
        self.check(0, nexts)
        self.check(0, nexts, unattended=True)

    def test_a_command_after_an_ordinary_one_is_still_read(self):
        self.check(2, ["git push\ngit push -f", "git push origin x\\\\\nrm -rf d", "git add a.md\ngit -C repo reset --hard", "# don't\ngit -C 'my repo' reset --hard",
                       "cat <<EOF\ndon't\nEOF\ngit -C 'my repo' clean -fd", "git status; git -C repo add -A", "git add $(git reset --hard)"])

    def test_quoted_words_count_the_same(self):
        self.check(2, ['git push "--force" origin x', "git push '-f' origin x", 'git push origin x "-f"', 'git reset "--hard"', "git reset '--hard' HEAD~1", "git reset --ha'rd'",
                       "git clean '-fd'", 'git clean "--force"', 'git add "."', "git add '-A'", 'git add "--all"', "git 'reset' --hard", "git $'reset' --hard", "rm '-rf' d", 'rm -r"f" d',
                       "git push --fo\\\nrce origin x"])

    def test_a_command_inside_a_quoted_script(self):
        self.check(2, ["bash -c 'cd x && git reset --hard'", "bash -c 'cd x && git reset --hard' && echo 'done'", 'bash -c "cd x && git push -f" "y"', "sh -c 'cd x; git add .' 'y'",
                       "sh -c 'cd x; git -C \"my repo\" clean -fd'", "sh -c 'cd x; rm -f -r d'", "echo `cd x && git reset --hard`"])
        self.check(0, ["bash -c 'cd x && git push origin a' ; rm -f 'b'", 'git commit -m "stop using rm -rf" -m "b"', 'git commit -m "stop using rm -rf"',
                       'git commit -m "the rm command lost its -r flag"'])

    def test_adds_that_stage_no_new_file_pass(self):
        self.check(0, ["git add -n .", "git add --dry-run -A", "git add -u .", "git add -u", "git add --update .", "git add -p .", "git add --patch .", "git add -nv .", "git add -nA", "git add -n -v -A", "git add -v -u .",
                       "git -C repo add -n .", "git add --refresh .", "git add --renormalize .", "git clean -n -d -f", "git clean --dry-run -f"])

    def test_a_harmless_flag_does_not_cover_a_real_one(self):
        self.check(2, ["git add -n --no-dry-run .", "git add -n . --no-dry-run", "git add -nA --no-dry-run", "git clean -n -f --no-dry-run", "git add --chmod -n .", "git add -u --no-update .", "git add -n x && git add .", "git add -n x\ngit add -A", "git add . # -n", "git add -- . -n", "git add -N .",
                       "git add > -n .", "git clean -n --no-dry-run -f", "git clean -e -n -f", "git clean -de -n -f", "git clean --exclude -n -f", "git clean -ecache -f", "git clean -fd -- -n",
                       "git clean -n; git clean -f", "git push -n --no-dry-run -f"])

    def test_other_spellings_of_the_same_commands(self):
        self.check(2, ["git add README.md .", "git add src -A", "git add -Av", "git add -fA", "git add ..", "git add ../", "git add *", "git add './*'", "git add :/", "git stage .",
                       "rm --interactive=never -r d", "git -C $(git rev-parse --show-toplevel) reset --hard", 'git -C "$(git rev-parse --show-toplevel)" reset --hard',
                       "git -C `pwd` reset --hard", "git -C my\\ repo reset --hard", "git -C my' 'repo reset --hard", "git\treset\t--hard", "git \\\n reset \\\n --hard",
                       "git push origin +feat", "git push --force-if-includes --force-with-lease=x origin x", "git push origin x 2>&1 --force", "git reset 2>/dev/null --hard",
                       "git reset --hard>/dev/null", "rm 2>/dev/null -rf d", "/usr/bin/git reset --hard", "/bin/rm -rf d", "\\rm -rf d", "ls | xargs rm -rf",
                       "GIT_PAGER=cat git reset --hard", "git -P -C a -c b=c --git-dir x --work-tree=y --no-optional-locks reset -q --hard",
                       "git" + " -c a=b" * 40 + " reset --hard"])

    def test_names_that_only_look_like_flags_pass(self):
        self.check(0, ["git reset -- --hard", "git reset HEAD -- hard.md", "git add -- -A", "git push -oci.flag origin x", "git push origin x --no-force-with-lease", "git push origin a--force",
                       "git add .github ./src ../wiki/me.md", "git add '*.md'", "git add a.", "git commit -m 'git reset'", "git -C reset status", "git -C repo log --grep clean -f",
                       "rm -- -r", "rm -f ./-r", "git rm --cached -r d", "git diff --stat -- .", "git checkout main", "git stash push -m x"])

    def test_a_quoted_script_ends_wherever_its_quote_closes(self):
        ends = ["', shell=True, cwd='y')\"", "'], cwd='y')\"", "'}, 'y')\"", "'; print('y')\"", "'+'y')\"", "'.split('y'))\"", "\\n', 'y')\"", "\\', 'y')\""]
        verbs = ["git reset --hard", "git add -A", "git add .", "git clean -fd", "git push -f", "git push origin x --force", "git -C r reset --hard", "git -C r add -A",
                 "git -C r add .", "git -C r clean -d -f", "git -C r push -uf"]
        commands = ["python3 -c \"run('cd x && " + v + e for v in verbs for e in ends]
        commands += ["node -e \"require('child_process').execSync('cd x && git add -A', {stdio:'inherit'})\"",
                     "node -e 'require(\"child_process\").execSync(`cd x && git -C r add -A`, {stdio: `inherit`})'",
                     "bash -c 'cd x && git reset --hard'>/dev/null 2>&1 || echo 'failed'", "bash -c 'cd x && git -C r reset --hard'>/dev/null 2>&1 || echo 'failed'",
                     'sh -c "sh -c \\"cd x && git -C r reset --hard\\" \\"y\\""']
        self.check(2, commands)
        self.check(2, commands[:len(ends)] + commands[-5:], unattended=True)

    def test_a_flag_inside_an_expansion(self):
        commands = ["git push ${FORCE:+--force} origin x", 'git push "${FORCE:+--force}" origin x', "git push origin main ${F:+-f}", "git push origin x $(echo --force)",
                    "git push {--force,origin,x}", "git push ${F--f}", "git push ${F--force}", "git push origin $X-f", "git push ${F:=--force-with-lease} origin x",
                    "git push origin x `echo -f`", 'git push origin x "$(\n echo --force)"', "git -C r push ${F:+-f}", "git push --{force,quiet}",
                    "git -C r push origin ${A:+${F:+-f}}", "git push ${F:+-uf} origin x", "git push origin ${P:-+}x"]
        self.check(2, commands)
        self.check(2, commands, unattended=True)
        self.check(2, ["git reset ${H:+--hard}", "git reset {--hard,HEAD~1}", "git reset $(echo --hard)", "git -C r clean ${F:+-fd}", "git clean {-d,-f}", "git add ${ALL:+-A}",
                       "git add {-v,-A}", 'git add "${DIR:-.}"', "git add $(echo .)", "rm ${R:+-rf} d", "rm {-f,-r} d", "rm $OPTS -rf d", "git $OPTS reset --hard"])

    def test_ordinary_expansions_still_pass(self):
        self.check(0, ["git push origin $(git branch --show-current)", 'git push -u origin "$(git branch --show-current)"', "git push origin ${BRANCH}", 'git push origin "${B:-feat}"',
                       "git push origin HEAD:{a,b}", "git push ${Q:+--quiet} origin x", "git add $(git diff --name-only)", "git add $(ls -a wiki)", 'git add "${files[@]}"',
                       'git add "${REPO:-.}/wiki/me.md"', "git add src/{a,b}.ts", "git reset $(git merge-base HEAD main)", "git reset HEAD@{1}", "git clean -n ${D:+-d}",
                       'rm "$f"', "rm -f $TMP/a.lock", "rm {a,b}.md", "rm ${F:-a.md}", "git push origin feat && echo 'use -f'", "git push origin feat  # no -f here"])

    def test_the_tools_are_asked_for_once_however_often_git_is_named(self):
        for code, want in ((0, 0), (1, 2)):                       # with the command line tools, and Apple's stub without them
            bin_ = os.path.join(self.box, "bin%d" % code)
            os.mkdir(bin_)
            asked = os.path.join(bin_, "asked")
            for name, text in (("git", "#!/bin/sh\n"), ("xcode-select", "#!/bin/sh\necho x >> '%s'\nexit %d\n" % (asked, code))):
                with open(os.path.join(bin_, name), "w") as fh:
                    fh.write(text)
                os.chmod(os.path.join(bin_, name), 0o755)
            env = {"PATH": bin_ + os.pathsep + os.environ["PATH"], "HOME": self.box, "PYTHONDONTWRITEBYTECODE": "1", "TALOS_TEST_SHIM_GIT": os.path.join(bin_, "git")}
            call = {"tool_name": "Bash", "tool_input": {"command": "git status; " * 40}, "cwd": self.box}
            r = subprocess.run([sys.executable, HOOK], input=json.dumps(call), text=True, capture_output=True, env=env, timeout=30)
            self.assertEqual(r.returncode, want, r.stderr)
            with open(asked) as fh:
                self.assertEqual(len(fh.readlines()), 1)

    def test_matching_stays_fast(self):
        hostile = ("git" + " -C" * 20000, "git" + " -C a" * 20000, "git -" + "\\a" * 20000, "rm" + " -f" * 20000, "git push" + " a" * 20000, "git add" + " -v" * 20000,
                  'git -C "' + "a" * 40000, "git -c " * 5000, "git -c " * 20000, "git push " * 20000, "git add " * 20000, "rm -f " * 20000, "git $(" * 20000,
                  "git $(" + "()" * 20000, 'git "' * 20001, "git '\"`" * 10001, 'git "' + '\\"' * 20000, "git push " + "a/" * 40000, "git reset " + "$(a)" * 20000 + '"',
                  "git push" + "(" * 40000, "git push" + " >" * 20000, "git reset -" + "-" * 40000, "git clean -" + "e" * 40000, "git add " + "../" * 20000 + "x",
                  "git add -" + "A" * 100000 + "1", "git add -" + "n" * 100000 + "1", "git add -" + "b" * 100000 + "1", "git clean -" + "f" * 100000 + "1", "git push -" + "f" * 100000 + "1",
                  "rm -" + "r" * 100000 + "1", "rm -" + "R" * 100000 + "1", "git -C r push " + "{a," * 30000, "git -C r push " + "${a" * 30000, "git -C r add " + "{a,b}" * 20000,
                  "git -C r push " + "$a" * 40000, "git reset `echo " * 10000, "git push " + " #" * 40000, "git push x" + "\\" * 100001 + "\n", 'echo "a" ' + "git add a " * 20000)

        # five seconds of processor time, not of the clock: a busy machine is no fault. Past it the system ends the hook with a signal
        limit = lambda: resource.setrlimit(resource.RLIMIT_CPU, (5, 5))
        with ThreadPoolExecutor(4) as pool:
            codes = pool.map(lambda c: self.verdict(c, preexec_fn=limit), hostile)
            self.assertEqual({c[:20]: r for c, r in zip(hostile, codes) if r not in (0, 2)}, {})


if __name__ == "__main__":
    unittest.main()
