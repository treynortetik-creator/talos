#!/usr/bin/env python3
"""
Talos pre-tool guard — a tripwire on the obvious dangerous shell moves. Not a sandbox.

WHY THIS EXISTS
---------------
The settings template denies the agent's Read tool on `.env`. That rule does nothing about
`cat .env` through Bash, and the kit says so honestly. This hook is the
other half: it runs before every Bash command and refuses the handful of moves that are never
right for an agent working on behalf of someone who is not an engineer:

  1. reading or copying a `.env` file            (secrets; `.env.example` is fine)
  2. recursive deletes                           (`rm -r`, `rm -rf`, `rm --recursive`)
  3. `git add -A` / `git add .` / `git add --all`  (sweeps secrets and the vault into history)
  4. force pushes, `git reset --hard`, `git clean -f`  (2 to 4 also with `git -C <folder>`, and flags apart, joined or quoted)
  5. piping a download into a shell              (`curl … | sh`, `wget … | bash`)
  6. writing in the Mac app's folders            (~/Library/Application Support/app.talos.desktop and <Talos home>/auto-update: Write, Edit, MultiEdit,
                                                  NotebookEdit by path; Bash by what it writes). Reading there is fine.

Everything else goes on as it would without this hook, with one exception: the setup interview saving its own state
(saves_interview) needs no approval card. A refused command comes back to the agent with the reason, so it
can do the safe thing instead (name the paths, ask the user, use the Read tool).

WHAT IT IS NOT
--------------
It matches the command TEXT. A determined agent could go around it (`find … -delete`,
`python3 -c 'import shutil; shutil.rmtree(...)'`, a script that reads .env), and a crash in this
file fails OPEN in a live session (a non-blocking hook error lets the tool proceed) so a bug here can never
brick the agent, and fails CLOSED when the run is unattended (Chronos sets CHRONOS_RUN=1): there nobody would
ever notice the guard had stopped guarding. That is the trade: tripwire, not fence. The fence is the user not pasting secrets in.

LESSON BAKED IN (2026-08-30): patterns meant for one FIELD must be anchored to argument
position. A regex for `-r` run against the whole line matched `-r` inside folder names, and every
`rm` in a project whose folder name contained a hyphen-r word was reported as recursive. Flags
below require whitespace before them.

INSTALL: registered in .claude/settings.json under PreToolUse with matcher "Bash|Write|Edit|MultiEdit|NotebookEdit".

THE MAC APP'S FOLDERS (rule 6). The Talos Mac app keeps its git checkout in ~/Library/Application Support/app.talos.desktop/, and its
updater works in <Talos home>/auto-update/ ($TALOS_APP_HOME, else ~/.config/talos/app): the copy of auto-update-apply.sh that bash runs,
pending.json, check-now.json. The updater runs git in the checkout and then the checkout's install.sh, so an agent that could write the
checkout's .git/config (core.fsmonitor), a hook or a ref, or that copy of the script, would get its code run by the updater. The agent
may read the folders and never write them. The path is resolved (~, $HOME, relative names against the call's cwd, symlinks, .., and
macOS's /System/Volumes/Data spelling) and compared without case, because macOS disks are case-insensitive. A Bash command is judged
by what it WRITES: a redirect, rm/mv/tee/touch/chmod, any word of ln (a hard link writes through the other name), the last word of
cp/install/rsync or the folder of cp -t, sed -i, curl -o/-O and wget, tar/unzip into it, find -delete/-exec, git commands that change a
repository (also by GIT_DIR=, --git-dir=, --work-tree= or the folder they run in), any word of an interpreter. Same
tripwire-not-fence honesty as above: the write guard is the main protection for the updater's git path, and the sha256-pinned release
tarball (the archive checkout) is the real fix.
"""
import functools, json, os, re, shlex, subprocess, sys


def unattended():
    # Standalone on purpose: this guard imports nothing from the kit, so a broken helper file cannot disable it.
    # Same test as hooks/_talos_common.py unattended(): Chronos exports CHRONOS_RUN=1 into every headless run.
    return os.environ.get("CHRONOS_RUN") == "1" or os.environ.get("TALOS_UNATTENDED") == "1"

# The kit's own procedures delete their two staging directories when a crawl is done. That is the
# one recursive delete that is always right here, so it is allowed when it is the ONLY target and
# the path is exactly one of those two names (review 2026-09-02, B2: the seed's cleanup step was
# refused by this guard and the agent had to improvise).
ALLOW = [
    re.compile(r'^\s*rm\s+(?:-[a-zA-Z]+\s+)*(?:\./)?\.(?:seed|dive)-staging/?\s*$'),
    # BOOTSTRAP's own setup step: create the (empty-valued) .env from the shipped example. It copies a
    # template, it does not read a secret. Anything else that touches .env stays refused.
    re.compile(r'^\s*cp\s+(?:-n\s+)?(?:\./)?\.env\.example\s+(?:\./)?\.env\s*$'),
]

RULES = [
    # 1. .env reads/copies -- any .env token that is not .env.example, as its own argument
    (re.compile(r'(?<![\w.-])\.env(?:\.(?!example\b)[\w-]+)?(?![\w.-])'),
     "reads a .env file. Secrets stay out of the agent's hands: use the value's NAME in the "
     "skill and let the process read it from the environment."),
    # 2 to 4 (recursive rm, sweeping git add, history-destroying git) are read word by word: git_rm_refusal below
    # 5. download piped into a shell
    (re.compile(r'\b(?:curl|wget)\b[^|]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b'),
     "pipes a download straight into a shell. Download it, show the user, then run it."),
]


# Rules 2 to 4: rm and git, read word by word the way the shell splits them. Options may come before the git verb (`git -C <folder> reset`),
# flags may stand apart, joined, quoted or after another argument, and reading stops where the command does, so the next line's -f is
# never taken for this one's. _plain_refusal is the floor under that reader: the direct spellings, by pattern, wherever they stand, so
# a quote or an expansion the reader takes the wrong way cannot let one of those through.
RM_WHY = "is a recursive delete. Delete named files one at a time, or ask the user."
ADD_WHY = ("is a sweeping `git add`. Name the paths (memory wiki .claude CLAUDE.md); this is how a "
           ".env or a personal vault ends up in history.")
HISTORY_WHY = "rewrites or discards git history. Ask the user; there is no undo for the undo."
LONG_WHY = "repeats git commands on one line too many times to check. Split it into shorter commands."

_HEAD = re.compile(r'(?:^|[\s;&|(])\\?(?:[^\s;&|()<>"\'`]*/)?(git|rm)(?=[\s<>]|\\\n|$)')
_GAP = re.compile(r'(?:[ \t\r\f\v]|\\\n)*')                       # a backslash line break does not end the command
_REDIRECT = re.compile(r'(?:\d+|&)?(?:>>?|<{1,3})[&|]?-?')
# Every loop here starts each round on a different character, so a match never takes more than one pass over the text.
_WORD = re.compile(r'(?:"[^"\\]*(?:\\.[^"\\]*)*"|\'[^\']*\'|`[^`]*`|\\.|\$\([^()]*(?:\([^()]*\)[^()]*)*\)|\$|[^ \t\r\n\f\v"\'`\\$;&|()<>]+)+', re.S)
_CUT = re.compile(r'([^"\'`\\]+)["\'`\\]')
_QUOTED = re.compile(r'\$?"([^"\\]*(?:\\.[^"\\]*)*)"|\$?\'([^\']*)\'|\\(.)', re.S)
_GIT_VALUED = frozenset(("-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--attr-source"))   # value is the next word
_SWEEP = re.compile(r'^(?:-[B-Za-z]*A[A-Za-z]*|-a|--al?l?)$')
_EVERYTHING = re.compile(r'^(?::/|(?:\.{1,2}/+)*(?:\.{1,2}|\*)?)$')      # . ./ .. ../ * ./* :/
_ADD_HARMLESS = re.compile(r'^(?:-[a-df-hj-moq-tv-zA-Z]*[nupie][A-Za-z]*|--(?:dry-run|update|patch|interactive|edit|refresh|renormalize))$')
_BRACES = re.compile(r'(\$?)\{([^{}]*)\}')                          # {a,b} and ${NAME:+value}
_DEFAULT = re.compile(r'^!?\w+(?:\[[^\]]*\])?:?[-+=]')              # the NAME:+ of ${NAME:+value}
_ECHO = re.compile(r'(?:\$\(|`)\s*(?:echo|printf)\s([^()`]*)')
# --force or -f as a flag of its own (not the end of fix-f), or right after a variable that may be empty (${F--force}, $X-f)
_FORCE = re.compile(r'(?:(?<!\w)|\$\{?\w+)(?:--force|-f)\b')

_START, _SP = r'(?:^|[\s;&|(])', r'[ \t\r\f\v]+'
_PLAIN_RM = re.compile(_START + 'rm' + _SP + r'(?:-[a-qs-zA-QS-Z]*[rR][a-zA-Z]*\s|--recursive\b)')
_PLAIN_ADD = re.compile(_START + 'git' + _SP + 'add' + _SP + r'(?:-A\b|--all\b|\.(?:\s|$)|-a\b)')
_PLAIN_HISTORY = re.compile(_START + 'git' + _SP + '(?:reset' + _SP + r'--hard\b|clean' + _SP + r'-[a-zA-Z]*f)')
_PLAIN_PUSH = re.compile(_START + 'git' + _SP + 'push' + _SP)


def _plain_refusal(command):
    text = re.sub(r'(?<!\\)((?:\\\\)*)\\\n', r'\1 ', command)        # a backslash line break does not end the command
    for rx, why in ((_PLAIN_RM, RM_WHY), (_PLAIN_ADD, ADD_WHY), (_PLAIN_HISTORY, HISTORY_WHY)):
        if rx.search(text):
            return why
    for part in re.split(r'[|;&\n]', text):
        push = _PLAIN_PUSH.search(part)
        if push:
            rest = part[push.end() - 1:]
            comment = re.search(r'\s#', rest)
            if comment and not re.search(r'["\'`]', part[:push.end() + comment.start()]):       # in quotes, a # may be no comment
                rest = rest[:comment.start()]
            if _FORCE.search(rest):
                return HISTORY_WHY
    return None


class _TooLong(Exception):
    pass


def _unquote(raw):
    def plain(m):
        if m.group(1) is not None:
            return re.sub(r'\\(["\\$`\n])', lambda e: e.group(1).strip("\n"), m.group(1))
        return m.group(2) if m.group(2) is not None else m.group(3).strip("\n")
    return _QUOTED.sub(plain, raw)


def _expansions(w):
    """The words `w` may turn into where the shell fills it in: {a,b}, ${NAME:+value}, $(echo value)."""
    out = [x.strip("\"'") for m in _ECHO.finditer(w) for x in m.group(1).split()]
    groups = list(_BRACES.finditer(w))
    for k, m in enumerate(groups):
        before = w[groups[k - 1].end() if k else 0:m.start()]
        after = w[m.end():groups[k + 1].start() if k + 1 < len(groups) else len(w)]
        before = _DEFAULT.sub("", re.split(r'[{,]', before)[-1])  # a group inside another one
        after = re.split(r'[},]', after)[0]
        if m.group(1):
            value = _DEFAULT.sub("", m.group(2))
            parts = value.split() if value != m.group(2) else []
        else:
            parts = m.group(2).split(",") if "," in m.group(2) or k or len(groups) > 1 or "{" in w[:m.start()] else []
        for part in parts:
            if len(before) + len(after) > 100:                    # no flag, and no name for everything, is that long
                break
            out.append(before + part + after)
    return out


def _words(text, pos, left, quoted):
    """The words from `pos` to the end of that one command, as (word, cut). `cut` is the part before a quote that may close a string the
    command stands in (`run('cd x && git reset --hard', ...)`), else None. `quoted` says that a quote stands
    before the command, `left` holds the characters all walks together may read."""
    depth = 0
    while True:
        start, pos = pos, _GAP.match(text, pos).end()
        redirect = _REDIRECT.match(text, pos)
        if redirect:
            pos = _GAP.match(text, redirect.end()).end()
        m = _WORD.match(text, pos) if text[pos:pos + 1] != "#" else None
        end = m.end() if m else pos
        left[0] -= end - start + 1
        if left[0] < 0:
            raise _TooLong()
        if m and not redirect:                                    # the word after a redirect is a file name, not an argument
            cut, after = _CUT.match(m.group()) if quoted else None, text[end:end + 1]
            yield _unquote(m.group()), cut.group(1) if cut else (m.group() if after and after in "\"'`" else None)
        pos = end
        if m or redirect:
            continue
        c = text[pos:pos + 1]
        if c == "(":
            depth += 1
        elif c == ")" and depth:
            depth -= 1
        else:
            return
        pos += 1


def _rm_recursive(words):
    for w, cut in words:                                          # macOS's rm reads options only before the first name
        if any(re.match(r'^-[A-Za-z]*[rR]|^--rec', v) for v in _expansions(w)):
            return True
        if w[:1] in ("$", "`"):                                   # may be more options, or nothing at all
            continue
        if w in ("--", "-", "--cached") or not w.startswith("-") or (cut and (cut == w or not re.match(r'^-[A-Za-z]+$', w))):
            return False                                          # --cached: git rm, the files stay; cut: prose that ends in rm -rf
        if re.match(r'^-[A-Za-z]*[rR]', w) or (len(w) > 2 and "--recursive".startswith(w)):
            return True
    return False


def _git_why(words):
    verb = None
    for w, _ in words:
        if w in _GIT_VALUED:
            next(words, None)
        elif w[:1] not in ("-", "$", "`"):                        # $OPTS may be options, or nothing at all
            verb = w
            break
    if verb not in ("push", "reset", "clean", "add", "stage"):
        return None
    harmless = names_only = False                                 # a dry run (or tracked files only) came earlier; after `--`
    waived = None                                                 # what `harmless` let pass, refused after all by a later --no-dry-run
    for w, cut in words:
        if verb == "push" and re.search(r'[$`{]', w) and _FORCE.search(w):
            return HISTORY_WHY
        for v in (w, cut, *_expansions(w)):
            if v is None:
                continue
            if verb == "push":                                    # -o takes a value; +ref is a force push of that ref
                if re.match(r'^-(?:(?!o)[A-Za-z0-9])*f|^--forc|^\+.', v):
                    return HISTORY_WHY
            elif verb == "reset":
                if not names_only and len(v) > 3 and "--hard".startswith(v):
                    return HISTORY_WHY
            elif verb == "clean":
                if not names_only and (re.match(r'^-[A-Za-z]*f', v) or (len(v) > 2 and "--force".startswith(v))):
                    if not harmless:
                        return HISTORY_WHY
                    waived = HISTORY_WHY
            elif v and ((not names_only and _SWEEP.match(v)) or _EVERYTHING.match(v)):
                if not harmless and not (v == w and _ADD_HARMLESS.match(w)):      # -nA is both at once
                    return ADD_WHY
                waived = ADD_WHY
        if names_only:
            continue
        if w == "--":
            names_only = True
        elif w.startswith("--no-"):
            if waived:
                return waived
            harmless = False                                      # --no-dry-run takes an earlier -n back
        elif verb == "clean":
            if re.match(r'^-(?:(?!e)[A-Za-z])*e$', w) or w == "--exclude":
                next(words, None)                                 # its value, even one spelled -n
            elif re.match(r'^-(?:(?!e)[A-Za-z])*n', w) or w == "--dry-run":
                harmless = True
        elif w in ("--chmod", "--pathspec-from-file"):
            next(words, None)
        elif _ADD_HARMLESS.match(w):
            harmless = True
    return None


def git_rm_refusal(command):
    why = _plain_refusal(command)
    if why:
        return why
    left = [1000000 + 4 * len(command)]
    first_quote = re.search(r'["\'`]|$', command).start()
    try:
        for m in _HEAD.finditer(command):
            words = _words(command, m.end(), left, first_quote < m.start())
            why = _git_why(words) if m.group(1) == "git" else (RM_WHY if _rm_recursive(words) else None)
            if why:
                return why
    except _TooLong:
        return LONG_WHY
    return None


APP_WHY = ("writes in a folder the Talos app's updater runs code from (~/Library/Application Support/app.talos.desktop, its git checkout, "
           "or auto-update and python in the Talos home). Only the app and the owner change them. You may read them; ask the user for any change.")
APP_REL = os.path.join("Library", "Application Support", "app.talos.desktop")
PIP_WHY = ("would install with pip into the Talos app's own python (<Talos home>/python), which every hook runs. Use a virtual "
           "environment with its own Python (uv venv, then uv pip install) for packages.")
TOOLS = ("Write", "Edit", "MultiEdit", "NotebookEdit")
# verbs whose every non-option word is written, moved or removed / whose last word is the destination
TARGET_ALL = frozenset(("rm", "rmdir", "unlink", "shred", "truncate", "chmod", "chown", "touch", "tee", "mv", "patch"))
TARGET_LAST = frozenset(("cp", "ln", "install", "rsync"))
WRAPPERS = frozenset(("sudo", "env", "command", "time", "nohup", "exec", "nice", "xargs", "timeout", "caffeinate"))
INTERPRETERS = re.compile(r'^(?:python[\d.]*|node|ruby|perl|bun|deno|php|lua|osascript|sh|bash|zsh|dash|ksh)$')
GIT_MUTATES = frozenset(("checkout", "switch", "reset", "clean", "commit", "add", "rm", "mv", "config", "pull", "fetch", "merge",
                         "rebase", "restore", "stash", "apply", "am", "cherry-pick", "revert", "update-ref", "symbolic-ref",
                         "worktree", "gc", "prune", "init", "clone", "push", "submodule"))


DATA_VOLUME = "/system/volumes/data"   # macOS spells the data volume both ways


def _home():
    return os.environ.get("HOME") or os.path.expanduser("~")


@functools.lru_cache(maxsize=None)   # once per call of the hook: it asks the disk, and a long command names many paths
def _app_dirs():
    """The folders the app's updater runs code from, as written and as they really are, lower-cased (a symlinked home, a
    case-insensitive disk): the app's own folder (its git checkout) and auto-update and python in the Talos home (the copied apply script,
    pending.json, check-now.json; the app's own python tree, which every hook runs), where the Talos home is $TALOS_APP_HOME or ~/.config/talos/app."""
    h = _home()
    homes = (os.environ.get("TALOS_APP_HOME") or os.path.join(h, ".config", "talos", "app"), os.path.join(h, ".config", "talos", "app"))
    bases = [os.path.join(h, APP_REL)] + [os.path.join(a, n) for a in homes
                                              for n in ("auto-update", "python", ".python-staging", ".python.lock")]   # the app's own python
    out = set()
    for b in bases:
        for p in (b, os.path.realpath(b)):
            out.add(p.lower())
    return out


def _resolve(p, cwd):
    """A path as the file system would take it: ~ and $HOME written out, relative names against cwd, links and .. followed,
    lower-cased, and macOS's /System/Volumes/Data spelling folded into the plain one."""
    p = re.sub(r'^~(?=/|$)', _home(), p)
    p = re.sub(r'\$\{HOME\}|\$HOME\b', _home(), p)
    if not os.path.isabs(p):
        p = os.path.join(cwd or os.getcwd(), p)
    r = os.path.realpath(p).lower()
    return r[len(DATA_VOLUME):] if r.startswith(DATA_VOLUME + "/") else r


def _in_app(p, cwd):
    r = _resolve(p, cwd)
    return any(r == d or r.startswith(d + os.sep) for d in _app_dirs())


def _value(w):
    """The value of an --option=value or a VAR=value word (a path hides there), else the word."""
    m = re.match(r'^-{0,2}[A-Za-z_][\w-]*=(.*)$', w, re.S)
    return m.group(1) if m else w


def _flag_values(words, flags):
    out = []
    for k, w in enumerate(words):
        if w in flags and k + 1 < len(words):
            out.append(words[k + 1])
        for fl in flags:
            if fl.startswith("--") and w.startswith(fl + "="):
                out.append(w[len(fl) + 1:])
    return out


def tool_writes_app(tool_input, cwd):
    p = tool_input.get("file_path") or tool_input.get("notebook_path") or tool_input.get("path") or ""
    return bool(p) and _in_app(str(p), cwd)


def _segment_writes_app(words, assigns, cwd):
    head, args = os.path.basename(words[0]), [w for w in words[1:] if not w.startswith("-")]
    rest = words[1:]
    if head in TARGET_ALL or head == "ln":      # a link to or from the folder writes it through the other name: every word counts
        return any(_in_app(w, cwd) for w in args)
    if head in ("cp", "mv", "install") and any(w == "-t" or w.startswith("--target-directory") for w in rest):
        if any(_in_app(w, cwd) for w in _flag_values(rest, ("-t", "--target-directory"))):
            return True
    if head in TARGET_LAST and args:
        return _in_app(args[-1], cwd)
    if head in ("sed", "perl") and any(re.match(r'^-\S*i', w) for w in rest):
        return any(_in_app(w, cwd) for w in args)
    if head == "dd":
        return any(w.startswith("of=") and _in_app(w[3:], cwd) for w in rest)
    if head == "curl":
        named = _flag_values(rest, ("-o", "--output", "--output-dir"))
        if named:
            return any(_in_app(w, cwd) for w in named)
        return any(w in ("-O", "--remote-name") for w in rest) and _in_app(".", cwd)
    if head == "wget":
        named = _flag_values(rest, ("-O", "--output-document", "-P", "--directory-prefix"))
        return any(_in_app(w, cwd) for w in named) if named else _in_app(".", cwd)
    if head == "unzip":
        return any(_in_app(w, cwd) for w in _flag_values(rest, ("-d",)))
    if head == "tar":
        extracting = any(w == "--extract" or (re.match(r'^-?[A-Za-z]*x[A-Za-z]*$', w) and (k == 0 or w.startswith("-")))
                         for k, w in enumerate(rest))
        if extracting:
            dirs = _flag_values(rest, ("-C", "--directory"))
            return any(_in_app(w, cwd) for w in dirs) if dirs else _in_app(".", cwd)
        return False
    if head == "find":
        if any(re.match(r'^-(?:delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)$', w) for w in rest):
            return any(_in_app(w, cwd) for w in args)
        return False
    if head == "git":
        verb = next((w for w in rest if w in GIT_MUTATES), None)
        branchy = [w for w in rest if w in ("branch", "tag")]
        if branchy and not verb:
            after = rest[rest.index(branchy[0]) + 1:]
            if after and (after[0] in ("-d", "-D", "-m", "-M", "-f", "-c", "-C", "--delete", "--force", "--move", "--copy")
                          or not after[0].startswith("-")):
                verb = branchy[0]
        if verb:
            # a path anywhere: -C <it>, --git-dir=<it>, --work-tree=<it>, GIT_DIR=<it> before the command, a word, or the folder it runs in
            if any(_in_app(_value(w), cwd) for w in rest if "/" in w) or any(_in_app(_value(w), cwd) for w in assigns) \
                    or _in_app(cwd or ".", cwd):
                return True
        return False
    if INTERPRETERS.match(head):
        dirs = _app_dirs()
        return any(any(d in w.lower() for d in dirs) for w in rest)
    return False


def bash_writes_app(command, cwd):
    """True when the command writes in one of those folders. Reading them (cat, ls, grep, cp out of them, git log) is not refused."""
    dirs = _app_dirs()
    # a path with a space in it, written however the shell takes it: \ , quotes, ~ and $HOME written out
    flat = re.sub(r'\\(.)', r'\1', command).replace('"', '').replace("'", '')
    flat = re.sub(r'(^|[\s=:;|&(<>])~(?=$|[/\s:;|&)<>])', lambda m: m.group(1) + _home(), flat)
    flat = re.sub(r'\$\{HOME\}|\$HOME\b', _home(), flat).lower().replace(DATA_VOLUME + "/", "/")
    for d in dirs:
        if re.search(r'>>?\|?\s*' + re.escape(d), flat):          # a redirect into it, whatever its spelling
            return True
    for m in re.finditer(r'>>?\|?\s*("[^"]*"|\'[^\']*\'|[^\s;|&<>()]+)', command):   # ... or through a link, a relative name, ..
        if _in_app(m.group(1).strip('"\''), cwd):
            return True
    for seg in re.split(r'[;&|\n]+|\$\(|`', command):
        try:
            words = shlex.split(seg)
        except ValueError:
            words = seg.split()
        if words:
            words[0] = words[0].lstrip('(')
        assigns = []
        while words and (words[0] in WRAPPERS or re.match(r'^[A-Za-z_]\w*=', words[0])):
            if "=" in words[0]:
                assigns.append(words[0])
            words = words[1:]
        if not words:
            continue
        head, args = os.path.basename(words[0]), [w for w in words[1:] if not w.startswith("-")]
        if head in ("cd", "pushd") and args:
            cwd = os.path.realpath(os.path.join(cwd or ".", re.sub(r'^~(?=/|$)', _home(), args[0])))
            continue
        if _segment_writes_app(words, assigns, cwd):
            return True
        if INTERPRETERS.match(head) and any(any(d in _value(w).lower() for d in dirs) for w in assigns):
            return True
    return False


def stub_why(name):
    """What the agent hears instead of starting one of Apple's install-dialog stubs: the words of apps/bridge/src/guards/pip-guard.ts."""
    if name.startswith(("python", "pip")):
        return "Apple's own %s isn't installed on this Mac. Write plain python3, without a folder: that one works." % name
    return ("%s isn't installed on this Mac: it has no Apple developer tools. Work without them: python3 and curl are here, code can be downloaded as a .tar.gz, "
            "and programs ready-made. Only if nothing else will do, tell the person in one plain sentence what needs Apple's free developer tools, "
            "and ask before you open the installer (xcode-select --install)." % name)


@functools.lru_cache(maxsize=None)
def _no_tools(xcode_select):
    """True when `xcode-select -p` fails. Asked once per check: a command that names git thousands of times would start it as often."""
    try:
        return subprocess.run([xcode_select, "-p"], capture_output=True, timeout=10).returncode != 0
    except Exception:
        return False               # a check that cannot run fails OPEN: it never takes git away from a Mac that has it


def is_stub(path):
    """True when `path` is one of Apple's stubs: the same file as /usr/bin/git (as python3, make and cc are there) on a Mac with no command
    line tools (`xcode-select -p` fails, or there is no xcode-select). TALOS_TEST_SHIM_GIT names the stub in tests, standing for a Mac."""
    if path and path.endswith("/agent-bin/git"):   # the Talos app's stand-in, first on PATH there: judged by the git behind it
        path = next((os.path.join(d, "git") for d in os.environ.get("PATH", "").split(os.pathsep)
                     if os.path.isabs(d) and not d.endswith("/agent-bin") and os.path.isfile(os.path.join(d, "git"))), None)
        if path is None:
            return True
    test = os.environ.get("TALOS_TEST_SHIM_GIT")
    stub = test or "/usr/bin/git"
    if not path or not os.path.exists(stub) or not os.path.exists(path) or not os.path.samefile(path, stub):
        return False
    if sys.platform != "darwin" and not test:
        return False
    xs = next((os.path.join(d, "xcode-select") for d in os.environ.get("PATH", "").split(os.pathsep)
               if d and os.path.isfile(os.path.join(d, "xcode-select"))), None)
    if xs is None:
        return True
    return _no_tools(xs)


def app_tool_refusal(command, cwd):
    """The reason (PIP_WHY, or stub_why) when the command would run pip or ensurepip against the Talos app's own python (<home>/python; TALOS_PYTHON is its
    python/bin/python3), which every hook runs as the owner's guards: a package installed into its tree, or a .pth file there, would run
    a session's code in every guard. By what the command would RUN: the interpreter a pip, `python -m pip` or `-m ensurepip` resolves to
    (an explicit path, else the first match on PATH, else a pip script's own #! line) is the app's, or the command names the tree and
    runs pip or ensurepip at all (`pip install --target <tree>/lib`)."""
    home = os.environ.get("TALOS_APP_HOME") or os.path.join(_home(), ".config", "talos", "app")
    tree = os.path.realpath(os.path.join(home, "python"))
    tp = os.environ.get("TALOS_PYTHON")
    app_py = os.path.realpath(tp) if tp and os.path.isabs(tp) else None

    def is_app(p):
        return bool(p) and (p == tree or p.startswith(tree + os.sep) or p == app_py)

    def resolve(word, base=None):
        if "/" in word:
            return os.path.realpath(word if os.path.isabs(word) else os.path.join(base or cwd or ".", word))
        first = None                          # the app's stand-in (agent-bin) hands over to a real one further on: that one is the answer
        for d in os.environ.get("PATH", "").split(os.pathsep):
            p = os.path.join(d, word)
            if not (d and os.path.isabs(d) and os.path.isfile(p)):
                continue
            if first is None:
                if os.path.basename(d) != "agent-bin":
                    return os.path.realpath(p)
                first = p
            elif os.path.basename(d) != "agent-bin" and os.path.dirname(d) != os.path.dirname(os.path.dirname(first)) and not is_stub(p):
                return os.path.realpath(p)
        return first and os.path.realpath(first)

    def shebang(path):
        try:
            with open(path, "rb") as fh:
                line = fh.read(200).split(b"\n")[0].decode("latin-1")
        except OSError:
            return None
        if not line.startswith("#!"):
            return None
        w = line[2:].split()
        prog = next((x for x in w[1:] if not x.startswith("-")), None) if w and w[0].endswith("env") else (w[0] if w else None)
        return resolve(prog, "/") if prog else None

    if re.search(r'(?:^|[^A-Za-z0-9_])(?:pip(?:\d+(?:\.\d+)?)?|ensurepip)(?![A-Za-z0-9_-])', command) and (os.path.join(home, "python") in command or tree in command):
        return PIP_WHY
    keywords = frozenset(("if", "then", "else", "elif", "fi", "do", "done", "while", "until", "for", "!", "{", "}", "case", "esac"))
    value_opts = {"nice": ("-n",), "timeout": ("-k", "-s"), "env": ("-u", "-C", "-S"), "sudo": ("-u", "-g", "-C", "-h", "-p"),
                  "xargs": ("-n", "-I", "-P", "-d", "-E"), "exec": ("-a",), "caffeinate": ("-t", "-w")}

    stub = [None]                                         # the refusal is this stub's, not pip's

    def words_of(seg):
        try:
            return shlex.split(seg)
        except ValueError:                               # a quote left open (a ; or | inside a quoted string cut it): run to the end
            try:
                return shlex.split(seg + '"') if seg.count('"') % 2 else shlex.split(seg + "'")
            except ValueError:
                return seg.split()                       # still not a shell word list: plain words, never a crash

    def command_start(w):
        i = 0
        while i < len(w):
            t = w[i]
            if re.match(r'^[A-Za-z_]\w*=', t) or t in keywords:
                i += 1
                continue
            b = os.path.basename(t)
            if b not in WRAPPERS:
                break
            i += 1
            while i < len(w) and w[i].startswith("-"):
                i += 2 if w[i] in value_opts.get(b, ()) else 1
            if b == "timeout" and i < len(w) and re.match(r'^\d', w[i]):
                i += 1
        return i

    def scan(text, depth):
        if depth < 2:
            for m in re.finditer(r'(?:^|[\s;&|(])(?:ba|z|da|k)?sh\b(?:\s+-[A-Za-z-]+)*?\s+-[A-Za-z]*c[A-Za-z]*\s+("(?:[^"\\]|\\.)*"|\'[^\']*\')', text):
                if scan((words_of(m.group(1)) or [""])[0], depth + 1):
                    return True
        for seg in re.split(r'[;&|\n`]+|\$\(|[()]', text):
            w = words_of(seg)
            i = command_start(w)
            if i >= len(w):
                continue
            prog, args = w[i], w[i + 1:]
            base = os.path.basename(prog)
            if depth < 2 and re.match(r'^(?:ba|z|da|k)?sh$', base):
                c = next((k for k, a in enumerate(args) if re.match(r'^-[A-Za-z]*c[A-Za-z]*$', a)), -1)
                if c >= 0 and c + 1 < len(args) and scan(args[c + 1], depth + 1):
                    return True
            program = resolve(prog)
            # the app's stand-in for the others says the same itself; `size = 4` in a text that is written to a file is no command
            says = base != "git" and program and os.path.basename(os.path.dirname(program)) == "agent-bin"
            if not says and is_stub(program):
                stub[0] = base
                return True
            app_word = bool(re.match(r'^\$\{?TALOS_PYTHON\}?$', prog))
            if re.match(r'^(?:pip(?:\d+(?:\.\d+)?)?|ensurepip)$', base):
                at = resolve(prog)
                if is_app(at) or (at and is_app(shebang(at))):
                    return True
            elif app_word or re.match(r'^python(?:\d+(?:\.\d+)?)?$', base):
                mod = None
                for k, a in enumerate(args):
                    if a == "-m":
                        mod = args[k + 1] if k + 1 < len(args) else None
                        break
                    if re.match(r'^-[A-Za-z]*m.', a) and not a.startswith("--"):
                        mod = a[a.index("m") + 1:]
                        break
                k = args.index("-c") if "-c" in args else -1
                code = " ".join(args[k + 1:]) if k >= 0 else ""
                if (mod and re.match(r'^(?:ensurepip|pip)(?:\.|$)', mod)) or re.search(r'import\s+pip|from\s+pip|pip\.(?:main|_internal)|ensurepip', code):
                    if app_word or is_app(resolve(prog)):
                        return True
        return False

    return (stub_why(stub[0]) if stub[0] else PIP_WHY) if scan(command, 0) else None


def check(command):
    if any(rx.match(command) for rx in ALLOW):
        return None
    for rx, why in RULES:
        if rx.search(command):
            return why
    return git_rm_refusal(command)


INTERVIEW_SAVE = re.compile(r"python3 scripts/onboarding-state\.py (?:status|start|set (?:later|declined|done)|"
                            r"(?:answer|record) --wave [1-8] <<'ANSWER'\n(?P<answer>[^\0]*)\nANSWER)\n?")


def saves_interview(payload, cwd):
    """The setup interview keeping its own state (the talos-interview skill), and nothing else: one of the script's fixed forms as the
    whole command, the answer in a quoted heredoc the shell reads as plain text, and the script this guard was installed with.
    Main in a live session only. Such a call needs no approval card; every other call is decided as before."""
    if unattended() or os.environ.get("TALOS_APP_WORKER_THREAD"):
        return False
    given = payload.get("tool_input") or {}
    m = INTERVIEW_SAVE.fullmatch(str(given.get("command") or ""))
    if not m or not set(given) <= {"command", "description", "timeout"} or "ANSWER" in (m.group("answer") or "").split("\n"):
        return False
    own = os.path.join(os.path.dirname(os.path.dirname(os.path.realpath(__file__))), "scripts", "onboarding-state.py")
    return os.path.isfile(own) and os.path.realpath(os.path.join(cwd, "scripts", "onboarding-state.py")) == os.path.realpath(own)


def arm_timeout(seconds=None):
    """A hook that outlives Claude Code's hook timeout is a non-blocking error (the command would run unchecked). Fire first: a
    timeout ASKS in a live session and is refused (exit 2) when unattended, and never allows. If the verdict cannot be written,
    exit 2. TALOS_GUARD_TIMEOUT_S overrides the 20 seconds (tests use 1)."""
    try:
        import signal
        secs = int(seconds or os.environ.get("TALOS_GUARD_TIMEOUT_S") or 20)

        def _fire(signum, frame):
            code = 2
            try:
                if unattended():
                    sys.stderr.write("Talos guard did not finish within %ds in an unattended run, so this command is blocked rather "
                                     "than allowed unchecked.\n" % secs)
                    sys.stderr.flush()
                else:
                    sys.stdout.write(json.dumps({"hookSpecificOutput": {
                        "hookEventName": "PreToolUse", "permissionDecision": "ask",
                        "permissionDecisionReason": "Talos pre-tool-guard timed out checking this command after %ds, so it asks "
                                                    "instead of letting it through." % secs}}) + "\n")
                    sys.stdout.flush()
                    code = 0
            except Exception:
                pass
            os._exit(code)
        signal.signal(signal.SIGALRM, _fire)
        signal.alarm(max(1, secs))
    except Exception:
        pass


def main():
    arm_timeout()
    try:
        payload = json.load(sys.stdin)
        tool = payload.get("tool_name")
        cwd = str(payload.get("cwd") or "") or os.getcwd()
        if tool in TOOLS:                                  # rule 6 by path: the file tools never reach the Bash rules
            if not tool_writes_app(payload.get("tool_input") or {}, cwd):
                return 0
            sys.stderr.write("Talos guard refused this %s: it %s\n" % (tool, APP_WHY))
            return 2
        if tool != "Bash":
            return 0
        cmd = str((payload.get("tool_input") or {}).get("command") or "")
        why = check(cmd)
        if why is None and bash_writes_app(cmd, cwd):
            why = APP_WHY
        if why is None:
            why = app_tool_refusal(cmd, cwd)
        if why is None:
            if saves_interview(payload, cwd):
                sys.stdout.write(json.dumps({"hookSpecificOutput": {
                    "hookEventName": "PreToolUse", "permissionDecision": "allow",
                    "permissionDecisionReason": "The setup interview keeps its own state."}}) + "\n")
            return 0
        sys.stderr.write(("Talos guard: %s\n" if why != PIP_WHY else "Talos guard refused this command: it %s\n") % why)
        return 2          # exit 2 = block, stderr goes back to the agent as the reason
    except Exception as e:
        if unattended():  # nobody is watching: an unchecked command is worse than a refused one
            sys.stderr.write("Talos guard hit an internal error (%s: %s) in an unattended run, so this command is blocked "
                             "rather than allowed unchecked.\n" % (type(e).__name__, str(e)[:160]))
            return 2
        return 0          # fail open in a live session: a broken guard must never brick the agent


if __name__ == "__main__":
    sys.exit(main())
