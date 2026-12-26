#!/usr/bin/env python3
"""plugin-settings.py: the .claude/settings.json half of moving an agent onto the Talos plugin (and back).

    plugin-settings.py fresh      --agent DIR --template FILE --kit-home DIR
    plugin-settings.py to-plugin  --agent DIR --release DIR --kit-home DIR --migration ID
    plugin-settings.py from-plugin --agent DIR --migration ID
    plugin-settings.py reconcile  --agent DIR --old-release DIR --new-release DIR [--migration ID] [--dry-run]
    plugin-settings.py is-plugin  --agent DIR                 # exit 0 when settings.json already names the marketplace
    plugin-settings.py save-last-good --agent DIR             # exit 0 saved, 3 store not reachable

Used by install.sh (fresh) and by migrations/*-plugin-move.sh (to-plugin / from-plugin). Not for hand use.

What it changes in settings.json, and only that: two keys are added (extraKnownMarketplaces.talos-local, a local folder, and
enabledPlugins["talos@talos-local"]) and the commands of the OWNER's own hooks and status line (a file in hooks/ or scripts/ that the release does
not ship) are pointed at custom/, in whatever spelling they were written ($CLAUDE_PROJECT_DIR/hooks/x, "$CLAUDE_PROJECT_DIR"/hooks/x,
${CLAUDE_PROJECT_DIR}/hooks/x, hooks/x, ./hooks/x, hooks/sub/x, ~/<agent>/hooks/x, $HOME/<agent>/hooks/x, <agent folder>/hooks/x), with PYTHONPATH set so the moved script still finds
_talos_common. A script follows only when it plainly stands on its own (NEEDS_PLACE and
stands_alone below). One that does not, or is run from settings.local.json or ~/.claude/settings.json (neither is written), stops the
move before anything is changed and is named. The kit's own hook commands stay exactly as they are: they reach the active release through the hooks/ link, and
being fixed text they never change per release. (The plugin registers no hooks: a plugin that only project settings enable is
skipped in a folder nobody trusted, which `claude -p` runs in, so guards must live here.) Permissions, env, Chronos's
absolute-path hook and every other key stay as they are.

Before changing the file it keeps a copy next to it (<file>.bak-<migration id>) and prints a line; if the Talos app's
restore-last-good store is reachable ($TALOS_APP_HOME/last-good exists) it also saves a version there, in the format
apps/bridge/src/last-good.ts reads. The reverse is exact: when settings.json is still what to-plugin wrote, the original bytes
come back; if the owner has edited it since, only Talos's own changes are undone and the rest is kept (a .bak of that file is
kept too). Python 3.9, standard library only.
"""
import argparse
import copy
import datetime
import functools
import hashlib
import json
import os
import re
import shutil
import sys
import unicodedata

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import _rooted  # noqa: E402  (the marker check the supervisor makes too)
from _update_files import drop_retired_records, hook_line, hooks_of, place_memory_rules, retired_script  # noqa: E402

PLUGIN_KEY = "talos@talos-local"
MARKETPLACE = "talos-local"
# On a Talos distro the kit Main loads is root's sealed copy, and root's managed settings allow only that marketplace path,
# compared as written (not resolved): a link to it, or the home vendor, is blocked and Main would lose its kit (_rooted.py).
STATE_DIR = ".talos-pre-plugin"
STATE_FILE = "plugin-move.json"
SAYS = "it says the word "      # a stop whose way out is to reword the command
PYPATH = 'export PYTHONPATH="$CLAUDE_PROJECT_DIR/hooks${PYTHONPATH:+:$PYTHONPATH}"; '
DONE = re.compile(r"custom/(?:hooks|scripts)/[\w@+%,./-]+|\$CLAUDE_PROJECT_DIR/(?:hooks|scripts)\$\{PYTHONPATH|https?://[^\s;|&'\")]+")
# a folder on its own (cd hooks, python3 hooks), a name the shell completes (hooks/*.sh), or python3 -m hooks.x
WHOLE_FOLDER = r"(?<![\w.-])%s(?![\w.-]|/[\w@+%%,.-])|(?<![\w.-])%s/[^\s\"';|&]*[*?\[{$`]|-m\s+%s\."
# What a script may not say if it is to follow to custom/: the two folder names, a way to ask where it is itself, a cd to a computed
# place, and pulling another file in. Strict on purpose: a false stop costs the owner a step, a false pass costs the guard.
NEEDS_PLACE = re.compile(r"""\b(?:hooks|scripts)\b|dirname|\$\{?0(?!\d)|BASH_SOURCE|BASH_ARGV|\$\{[^}\n]*(?:%|:[hAa]\b)|\$\w+:[hAa]\b|\$\{\(%
    |__(?:file|dir|filename|path|spec)__|import\.meta|FindBin|readlink|realpath|argv\s*\[\s*0\s*\]|process\.argv|PROGRAM_NAME
    |co_filename|getsourcefile|getfile|sys\.path|require_relative|(?:require|import|from)\s*\(?\s*["']\.|^\s*from\s+\.
    |\b(?:cd|pushd|chdir)\b[^\n;|&]*[$`(]
    |(?:^|[;&|({!]|\b(?:then|do|else|builtin|command)\b)[ \t]*(?:source|\.)[ \t]+\S""", re.I | re.M | re.X)
# the one other file a moved Python script may import: Talos's own module, which PYPATH keeps in reach
TALOS_IMPORT = re.compile(r"^[ \t]*(?:from (_talos_\w+) import [\w, ]+|import (_talos_\w+)(?: as \w+)?)[ \t]*$", re.M)
# a kit command of this shape does nothing at all when its script is gone
INERT = re.compile(r'f="\$CLAUDE_PROJECT_DIR/hooks/[\w.-]+"; \[ -f "\$f" \] \|\| exit 0; ')
# env starting the program without our PYTHONPATH: env -i, env -, env -u PYTHONPATH
ENV_DROPS = re.compile(r"\benv(?:\s+(?:-u\s*\w+|-\w+|--[\w=-]+|\w+=\S*))*?\s+(?:-\w*i(?![\w=])|--ignore-environment|-(?=\s)|(?:-u\s*|--unset[= ])PYTHONPATH\b)")
INTERPRETER = re.compile(r"(?:python|node|ruby|perl)[\d.]*|bun|deno|bash|zsh|sh")
BIG = 256 * 1024
BIG_PROGRAM = 64 * 1024 * 1024
NOT_SCRIPTS = (".md", ".json", ".jsonl", ".txt", ".log", ".yaml", ".yml", ".csv")
SETTINGS = os.path.join(".claude", "settings.json")


def sha(b):
    return hashlib.sha256(b).hexdigest()


def render(d):
    return (json.dumps(d, indent=2, ensure_ascii=False) + "\n").encode("utf-8")


def load(path):
    with open(path, encoding="utf-8") as fh:
        d = json.load(fh)
    if not isinstance(d, dict):
        raise SystemExit("plugin-settings: %s is not a JSON object; nothing was changed" % path)
    return d


def write_atomic(path, data, mode=None):
    # settings.json can be a link into a dotfiles repo: os.replace on the link would swap it for a plain file and leave the repo's copy stale
    path = os.path.realpath(path) if os.path.exists(path) else path
    tmp = "%s.tmp.%d" % (path, os.getpid())
    with open(tmp, "wb") as fh:
        fh.write(data)
    if mode is not None:
        os.chmod(tmp, mode)
    os.replace(tmp, path)


def backup(path, mig, suffix=""):
    """Keep the file's current bytes as <path>.bak-<id>[suffix] (once) and say so. The migration runner checks this."""
    bak = "%s.bak-%s%s" % (path, mig, suffix)
    if not os.path.exists(bak):
        shutil.copy2(path, bak)
    print("migrate: %s touches %s (outside the Talos zone); the original is kept as %s" % (
        mig, os.path.relpath(path, os.path.dirname(os.path.dirname(path))), os.path.basename(bak)))
    return bak


def rooted():
    """A Talos distro (root's marker); a marker that is there but not root's stops the change, nothing written."""
    try:
        return _rooted.mode() == "rooted"
    except _rooted.Bad as e:
        raise SystemExit("plugin-settings: %s; open Talos in the tray and choose \"Update the kit\"" % e)


def market_entry(kit_home):
    return _rooted.market_entry() if rooted() else {"source": {"source": "directory", "path": os.path.abspath(kit_home)}}


# --------------------------------------------------------------------------- settings transforms
def with_plugin_keys(cfg, kit_home):
    """Add the marketplace and the enabled plugin. Returns (what the keys held before, for the reverse)."""
    prev = {"marketplace": copy.deepcopy((cfg.get("extraKnownMarketplaces") or {}).get(MARKETPLACE)),
            "enabled": (cfg.get("enabledPlugins") or {}).get(PLUGIN_KEY)}
    cur = prev["marketplace"]
    path = cur["source"].get("path") if isinstance(cur, dict) and isinstance(cur.get("source"), dict) else None
    if rooted():        # root's managed settings compare the path as written: only exactly root's kit is the same
        same = cur == market_entry(kit_home)
    else:
        same = (cur["source"].get("source") == "directory" and isinstance(path, str)
                and os.path.realpath(path) == os.path.realpath(kit_home)) if path is not None else False
    if not same:        # the same folder reached through a symlink is the same marketplace (not on a Talos distro): leave it
        cfg.setdefault("extraKnownMarketplaces", {})[MARKETPLACE] = market_entry(kit_home)
    cfg.setdefault("enabledPlugins", {})[PLUGIN_KEY] = True
    return prev


def hook_ref_re(agent):
    """A reference to a file in <agent>/hooks/ or <agent>/scripts/, in any spelling a settings.json command can use: $CLAUDE_PROJECT_DIR/hooks/x,
    "$CLAUDE_PROJECT_DIR"/hooks/x, ${CLAUDE_PROJECT_DIR}/hooks/x, the agent folder's absolute path (as given or resolved), or a
    relative hooks/x (not preceded by a path character, so custom/hooks/x and other-folder/hooks/x are not matched)."""
    paths = sorted({os.path.abspath(agent), os.path.realpath(agent)}, key=len, reverse=True)
    homes = []                  # the agent folder as ~/x and $HOME/x, when it is under the home folder
    for h in {os.path.abspath(os.path.expanduser("~")), os.path.realpath(os.path.expanduser("~"))}:
        for p in paths:
            if p.startswith(h.rstrip("/") + "/"):
                homes.append(p[len(h.rstrip("/")) + 1:])
    homes = sorted(set(homes), key=len, reverse=True)
    alts = [r'"?\$\{?CLAUDE_PROJECT_DIR\}?"?/', "(?:%s)/" % "|".join(re.escape(p) for p in paths)]
    if homes:
        alts.append(r'(?:~|"?\$\{?HOME\}?"?)/(?:%s)/' % "|".join(re.escape(p) for p in homes))
    alts.append(r"(?<![\w./$}~-])\./")
    alts.append(r"(?<![\w./$}~-])")
    return re.compile(r"(?P<pre>%s)(?P<name>(?:hooks|scripts)/(?:[\w@+%%,.-]+/)*[\w@+%%,.-]+)" % "|".join(alts))


def owner_files(agent, release):
    """{"hooks/<path>", "scripts/<path>"}: the owner's own files (the release does not ship them). plugin-move copies them to custom/."""
    out = set()
    for d in ("hooks", "scripts"):
        top = os.path.join(agent, d)
        for root, dirs, files in os.walk(top) if not os.path.islink(top) else ():
            dirs[:] = [n for n in dirs if n != "__pycache__"]
            for n in files + [n for n in dirs if os.path.islink(os.path.join(root, n))]:
                rel = os.path.relpath(os.path.join(root, n), agent)
                if n != ".DS_Store" and not os.path.lexists(os.path.join(release, rel)):
                    out.add(rel)
    return out


def fold(s):
    return unicodedata.normalize("NFC", s).casefold()       # a Mac disk takes a name in any letter case


def script_text(path):
    """The text of a regular, readable UTF-8 file of reasonable size, else None."""
    try:
        if not os.path.isfile(path) or os.path.getsize(path) > BIG:
            return None
        with open(path, "rb") as fh:
            text = fh.read().decode("utf-8")
    except (OSError, UnicodeError):
        return None
    return None if "\0" in text else text


def mentions(text, name, is_file=True):
    """Whether the folded `text` names the file `name`, or imports it by its stem (a folder counts only when imported)."""
    n = fold(name)
    return bool(is_file and re.search(r"(?<![\w-])%s(?![\w-])" % re.escape(n), text)
                or re.search(r"(?:import\w*|require\w*|from|use)\b[^\n;]*(?<![\w-])%s(?![\w-])" % re.escape(os.path.splitext(n)[0]), text))


def is_python(rel, text):
    first = text.split("\n", 1)[0]
    return rel.endswith(".py") or first.startswith("#!") and "python" in first


def stands_alone(agent, release, rel):
    """Whether the owner's script `rel` plainly needs nothing from where it is now, so that it works the same from custom/."""
    path = os.path.join(agent, rel)
    text = script_text(path)
    if text is None:
        return False
    if os.path.islink(path):        # relative, or into a folder that moves: the copy of the link would lead nowhere
        real = os.path.realpath(path)
        if not os.path.isabs(os.readlink(path)) or any(real.startswith(os.path.join(os.path.realpath(agent), d, "")) for d in ("hooks", "scripts")):
            return False
    if is_python(rel, text):
        top = rel.split(os.sep)[0]
        text = TALOS_IMPORT.sub(lambda m: "" if os.path.isfile(os.path.join(release, top, (m.group(1) or m.group(2)) + ".py")) else m.group(0), text)
    if NEEDS_PLACE.search(text):
        return False
    text, own = fold(text), os.path.basename(rel)
    for base in (agent, release):
        for d in ("hooks", "scripts"):
            for _, dirs, files in os.walk(os.path.join(base, d)):
                dirs[:] = [n for n in dirs if n != "uv-stand-ins"]      # its files are called python3, git, cc: any script may hold those words
                if any(n != own and mentions(text, n) for n in files if n not in (".DS_Store", "uv.sh")) or \
                        any(mentions(text, n, False) for n in dirs if n != "__pycache__"):
                    return False
    return True


@functools.lru_cache(maxsize=None)
def other_scripts(agent):
    """{file name: its path in the agent folder} for what lies outside the folders the move handles."""
    out = {}
    for root, dirs, files in os.walk(agent):
        skip = {"__pycache__", ".git", ".venv", "node_modules"} | ({"hooks", "scripts", "custom", STATE_DIR} if root == agent else set())
        dirs[:] = [n for n in dirs if n not in skip]
        for n in files:
            out.setdefault(n, os.path.relpath(os.path.join(root, n), agent))
    return out


def program_names(path, agent, owned):
    """The owner's file that a program which is not text names in its bytes, None when it names none, "" when that can't be told."""
    name, real = os.path.basename(path), os.path.realpath(path)
    if INTERPRETER.fullmatch(name) and (".venv" in path.split(os.sep) or not real.startswith(os.path.join(os.path.realpath(agent), ""))):
        return None
    wanted = [(os.path.basename(f).encode("utf-8", "surrogateescape").lower(), f) for f in sorted(owned)]
    if not wanted:
        return None
    try:
        if not os.path.isfile(path) or os.path.getsize(path) > BIG_PROGRAM:
            return ""
        tail, binary = b"", False
        with open(path, "rb") as fh:
            for chunk in iter(lambda: fh.read(1024 * 1024), b""):
                binary = binary or b"\0" in chunk
                buf = tail + chunk.lower()
                for n, f in wanted:
                    if n in buf:
                        return f
                tail = buf[-max(len(n) for n, _ in wanted):]
    except OSError:
        return ""
    return None if binary else ""       # no NUL byte: a script too long (or oddly encoded) to read as one


def talos_missing(path, text, release):
    """The first of Talos's own modules that the script at `path` names (or that one of them imports) and that is not beside it."""
    need = re.findall(r"""(?<!/hooks/)(?<!/scripts/)(?<![\s"']hooks/)(?<![\s"']scripts/)\b_talos_[a-z]+\b""", text)
    for n in need:                      # grows while it is read
        for d, ext in (("hooks", ".py"), ("scripts", ".py"), ("scripts", ".sh")):
            kit = os.path.join(release, d, n + ext)
            if os.path.isfile(kit):
                if not os.path.isfile(os.path.join(os.path.dirname(os.path.realpath(path)), n + ext)):
                    return n + ext
                need += [m for pair in TALOS_IMPORT.findall(script_text(kit) or "") for m in pair if m and m not in need]
                break
    return None


def kits_own(hook, direct, release):
    """True when nothing of the owner's is in this hook or status line: its command is today's, or one an earlier kit shipped whose script
    is not a file of the owner's now (`direct`), or does nothing without its script. A copy of the script elsewhere doesn't matter then."""
    p, cmd = os.path.join(release, "templates", "dot-claude", "settings.json"), hook["command"]
    if hook.get("args"):
        return False
    today = []
    if os.path.isfile(p):
        with open(p, encoding="utf-8") as fh:
            d = json.load(fh)
        today = [(d.get("statusLine") or {}).get("command")] + [h["command"] for k, _, _, h in flat_hooks(d.get("hooks"))]
    return cmd in today or shipped_by_kit(hook) and (not direct or bool(INERT.match(cmd)))


def wrapper_breaks(cmd, agent, owned, release, loose=True, seen=None, beside=None):
    """Why a script of the agent folder outside hooks/ and scripts/, run by `cmd`, would break (it names a file that will move,
    or misses a Talos file it uses), or None. `loose`: also stop on a path too loosely written to follow that ends in a script's
    name. A script's own text is looked through once more (`beside`: its folder), where what can't be read is let be."""
    seen = set() if seen is None else seen
    for p in sorted({os.path.abspath(agent), os.path.realpath(agent)}, key=len, reverse=True):
        cmd = cmd.replace(p + "/", "$CLAUDE_PROJECT_DIR/")
    words = re.findall(r"[^\s;|&<>()=]+", cmd.replace('"', "").replace("'", "")) + [a or b for a, b in re.findall(r"\"([^\"]+)\"|'([^']+)'", cmd)]
    for w in words:
        p = re.sub(r"^\$\{?CLAUDE_PROJECT_DIR\}?", lambda m: agent, w)
        p = os.path.normpath(os.path.join(agent, os.path.expanduser(re.sub(r"^\$\{?HOME\}?", "~", p))))
        rel = os.path.relpath(p, agent)
        top = rel.split(os.sep)[0]
        if top in ("hooks", "scripts", "custom") or p.lower().endswith(NOT_SCRIPTS):
            continue
        near = os.path.join(beside, os.path.basename(w)) if beside else ""
        if not os.path.isfile(p) and os.path.isfile(near):      # "$(dirname "$0")/lib.sh"
            p, rel = near, os.path.relpath(near, agent)
        if not os.path.isfile(p):
            # cd my-hooks && ./x.sh, "$D/x.sh", ${CLAUDE_PROJECT_DIR:-.}/x.sh: where it points can't be told
            if loose and owned and "://" not in w and ("/" in w or os.path.splitext(w)[1]):
                found = other_scripts(agent).get(os.path.basename(w))
                if found:
                    return "%s may be run by a path that can't be followed; write it as $CLAUDE_PROJECT_DIR/%s" % (found, found)
            continue
        if top == ".." or os.path.realpath(p) in seen:
            continue
        seen.add(os.path.realpath(p))
        text = script_text(p)
        if text is None:
            f = program_names(p, agent, owned)
            if f:
                return "%s names %s" % (rel, f)
            if f == "" and not beside:
                return "%s can't be checked" % rel
            continue
        missing = talos_missing(p, text, release)
        if missing:
            return "%s needs Talos's %s beside it" % (rel, missing)
        for f in sorted(owned):
            if mentions(fold(text), os.path.basename(f)):
                return "%s names %s" % (rel, f)
        if owned and re.search(r"(?<!claude/)(?<![\w.-])(?:hooks|scripts)/[^\s\"';|&]*[*?\[{$`]", text):
            return "%s picks files in hooks/ or scripts/ by pattern" % rel
        why = None if beside else wrapper_breaks(text, agent, owned, release, loose, seen, os.path.dirname(p))
        if why:
            return why
    return None


def follow(cmd, ref, owned, agent, release):
    """(the command with the owner's files under custom/, what in it may stop working after the move or None)."""
    files = [m.group("name") for m in ref.finditer(cmd) if m.group("name") in owned]
    bad = [f for f in files if not stands_alone(agent, release, f)]
    if bad:
        return cmd, bad[0]
    # what is left without the files that are followed, the release's own, the web addresses and what an unfinished move wrote before
    known = lambda m: " " if m.group("name") in owned or os.path.isfile(os.path.join(release, m.group("name"))) else m.group(0)
    left = fold(ref.sub(known, DONE.sub(" ", cmd)))
    for f in sorted(owned):
        if re.search(r"(?<![\w-])" + re.escape(fold(os.path.basename(f))) + r"(?![\w-])", left) or \
                any(f.startswith(m.group("name") + "/") for m in ref.finditer(cmd)):
            return cmd, f
    for d in ("hooks", "scripts"):
        if any(f.startswith(d + "/") for f in owned) and re.search(WHOLE_FOLDER % (d, d, d), left):
            used = r"(?:\b(?:cd|pushd|source|bash|sh|zsh|node|python[\d.]*)\s+|=|-m\s+)[\"']?(?:\./)?%s\b|%s/" % (d, d)
            return cmd, "the whole %s folder" % d if re.search(used, left) else SAYS + d
    if not files:
        return cmd, None
    cd = re.search(r"(?<![\w.-])(?:cd|pushd)\s", cmd)
    for m in ref.finditer(cmd):
        if cd and m.start() > cd.start() and m.group("pre") in ("", "./") and m.group("name") in owned:
            return cmd, "%s after a cd" % m.group("name")
    new = ref.sub(lambda m: m.group("pre") + "custom/" + m.group("name") if m.group("name") in owned else m.group(0), cmd)
    for f in files:
        text = script_text(os.path.join(agent, f))
        if is_python(f, text):
            run = cmd + "\n" + text.split("\n", 1)[0]
            if re.search(r"python[\d.]*(?:\s+-\w+)*\s+-\w*[IE]", run) or ENV_DROPS.search(run):
                return cmd, f           # python -I and -E ignore PYTHONPATH; env can drop it
            return PYPATH.replace("/hooks", "/" + f.split("/")[0]) + new, None
    return new, None


def user_settings():
    """The owner's own ~/.claude/settings.json, read and never written. {} when there is none or it is not valid JSON (said)."""
    path = os.path.join(os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude"), "settings.json")
    try:
        with open(path, encoding="utf-8") as fh:
            text = fh.read()
    except FileNotFoundError:
        return {}
    except (OSError, UnicodeError):
        raise SystemExit("plugin-move: stopped, nothing was changed. %s is there but can't be read, so its hooks could not be checked. "
                         "Make it readable, then run the update again." % path)
    try:
        d = json.loads(text)
        if isinstance(d, dict):
            return d
    except ValueError:
        pass
    print("plugin-move: note: %s is not valid settings JSON, so its hooks were not checked" % path)
    return {}


def move_owner_hooks(cfg, local, agent, release):
    """Point the owner's own hooks and status line (a file in hooks/ or scripts/ that the release does not ship) at custom/. The kit's own
    commands are not touched. settings.local.json (`local`) and ~/.claude/settings.json are never written. Returns ([{event, old, new}]
    for the reverse, [what cannot be followed]); the second never holds a command's text, which can have a password in it."""
    rewritten, stuck = [], []
    owned, ref = owner_files(agent, release), hook_ref_re(agent)    # owned can be empty and a moved guard still broken
    mine = user_settings()
    for name, c in ((".claude/settings.json", cfg), (".claude/settings.local.json", local), ("~/.claude/settings.json", mine)):
        hooks = c.get("hooks")
        cmds = [("statusLine", c.get("statusLine"))]
        for event, entries in hooks.items() if isinstance(hooks, dict) else ():
            for entry in entries if isinstance(entries, list) else []:
                hl = entry.get("hooks") if isinstance(entry, dict) else None
                cmds += [(event, h) for h in (hl if isinstance(hl, list) else [])]
        for event, h in cmds:
            old = h.get("command") if isinstance(h, dict) else None
            if not isinstance(old, str):
                continue
            args = [x for x in h["args"] if isinstance(x, str)] if isinstance(h.get("args"), list) else []
            direct = [m.group("name") for text in [old] + args for m in ref.finditer(text) if m.group("name") in owned]
            if kits_own(h, direct, release):
                continue
            new, why = old, wrapper_breaks(" ".join([old] + args), agent, owned, release, c is not mine)
            if c is mine:                   # it serves every folder: only a path to a file of the owner's here counts
                why = why or next(iter(direct), None)
            elif not why:
                new, why = follow(old, ref, owned, agent, release)
                if not why and (args or c is local):        # a form that is not rewritten: any file of the owner's in it stops the move
                    for text in [old] + args:
                        why = why or follow(text, ref, owned, agent, release)[1]
                    why = why or next(iter(direct), None)
            if why:
                stuck.append("%s in %s (%s)" % (event, name, why))
            elif new != old:
                rewritten.append({"event": event, "old": old, "new": new})
                h["command"] = new
    return rewritten, stuck


def was_line(hook):
    """What to add to the report when the hook was not as Talos shipped it."""
    return "" if shipped_by_kit(hook) and not hook.get("args") else ". You had changed it; the line was: %s" % hook_line(hook)


def drop_retired_hooks(cfg, release):
    """Take out the hooks that end with the move or with an update: every one that runs a script of RETIRED_RECORDS, and exactly a command an
    earlier kit shipped, which does nothing without its script; both only when the release has no such script. Left in,
    the next repair would ask for the owner's yes only to remove it. Returns restore_kit_hooks' `removed`."""
    removed, hooks = [], cfg.get("hooks")
    for event, entries in list(hooks.items()) if isinstance(hooks, dict) else ():
        if not isinstance(entries, list):
            continue
        kept = []
        for i, entry in enumerate(entries):
            hl = entry.get("hooks") if isinstance(entry, dict) else None
            gone = [h for h in (hl if isinstance(hl, list) else []) if retired_script(h, release)
                    or isinstance(h, dict) and isinstance(h.get("command"), str)
                    and not h.get("args") and INERT.match(h["command"]) and shipped_by_kit(h)
                    and not os.path.isfile(os.path.join(release, "hooks", _kit_script(h) or ""))]
            whole = bool(gone) and len(gone) == len(hl)
            if gone:
                removed.append({"event": event, "entry": i, "whole": whole, "matcher": entry.get("matcher"),
                                "value": copy.deepcopy(entry if whole else gone)})
                entry["hooks"] = [h for h in hl if h not in gone]
            if not whole:
                kept.append(entry)
        if len(kept) != len(entries):
            hooks[event] = kept
            if not kept:
                del hooks[event]
    return removed


def restore_kit_hooks(cfg, removed, rewritten):
    line = cfg.get("statusLine")
    for r in rewritten:                      # owner commands back to hooks/ and scripts/ (found by command: entry numbers shifted)
        if r["event"] == "statusLine" and isinstance(line, dict) and line.get("command") == r["new"]:
            line["command"] = r["old"]
        for entries in (cfg.get("hooks") or {}).values():
            for e in entries if isinstance(entries, list) else []:
                for h in (e.get("hooks") or []) if isinstance(e, dict) else []:
                    if isinstance(h, dict) and h.get("command") == r["new"]:
                        h["command"] = r["old"]
    for r in sorted(removed, key=lambda x: x["entry"]):
        lst = cfg.setdefault("hooks", {}).setdefault(r["event"], [])
        if r["whole"]:
            lst.insert(min(r["entry"], len(lst)), copy.deepcopy(r["value"]))
            continue
        for e in lst:
            if isinstance(e, dict) and e.get("matcher") == r["matcher"] and isinstance(e.get("hooks"), list):
                e["hooks"] = copy.deepcopy(r["value"]) + e["hooks"]
                break
        else:
            lst.insert(min(r["entry"], len(lst)), {"matcher": r["matcher"], "hooks": copy.deepcopy(r["value"])})


def without_plugin_keys(cfg, prev):
    mk = cfg.get("extraKnownMarketplaces")
    if isinstance(mk, dict):
        if prev.get("marketplace") is None:
            mk.pop(MARKETPLACE, None)
        else:
            mk[MARKETPLACE] = prev["marketplace"]
        if not mk:
            del cfg["extraKnownMarketplaces"]
    en = cfg.get("enabledPlugins")
    if isinstance(en, dict):
        if prev.get("enabled") is None:
            en.pop(PLUGIN_KEY, None)
        else:
            en[PLUGIN_KEY] = prev["enabled"]
        if not en:
            del cfg["enabledPlugins"]


# --------------------------------------------------------------------------- last-good store (apps/bridge/src/last-good.ts)
LAST_GOOD_FILES = (".mcp.json", ".claude/settings.json", ".claude/settings.local.json")


def last_good_dir():
    home = os.environ.get("TALOS_APP_HOME") or os.path.expanduser("~/.config/talos/app")
    return os.path.join(home, "last-good")


def save_last_good(agent):
    """Save the agent's setup files as a new version in the Talos app's restore-last-good store. Returns its name, or None
    when the store is not reachable (the bridge has never run here: no last-good folder) or nothing could be saved."""
    d = last_good_dir()
    if not os.path.isdir(d):
        return None
    files = {}
    for rel in LAST_GOOD_FILES:
        p = os.path.join(agent, rel)
        try:
            if os.path.isfile(p) and os.path.getsize(p) <= 1024 * 1024:
                text = open(p, encoding="utf-8").read()
                if isinstance(json.loads(text), dict):
                    files[rel] = text
        except Exception:
            continue
    if not files:
        return None
    names = [n for n in os.listdir(d) if re.fullmatch(r"\d{8}T\d{9}Z", n)]
    ms = int(datetime.datetime.now(datetime.timezone.utc).timestamp() * 1000)
    if names:
        t = max(datetime.datetime.strptime(n[:-4], "%Y%m%dT%H%M%S").replace(tzinfo=datetime.timezone.utc).timestamp() * 1000 + int(n[-4:-1])
                for n in names)
        ms = max(ms, int(t) + 1)
    when = datetime.datetime.fromtimestamp(ms / 1000, datetime.timezone.utc)
    name = when.strftime("%Y%m%dT%H%M%S") + "%03dZ" % (ms % 1000)
    tmp = os.path.join(d, ".tmp-plugin-move-%d" % os.getpid())
    shutil.rmtree(tmp, ignore_errors=True)
    for rel, text in files.items():
        os.makedirs(os.path.dirname(os.path.join(tmp, rel)), exist_ok=True)
        fd = os.open(os.path.join(tmp, rel), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
    meta = {"v": 1, "agent_dir": agent, "saved_at": when.strftime("%Y-%m-%dT%H:%M:%S.") + "%03dZ" % (ms % 1000),
            "files": [r for r in LAST_GOOD_FILES if r in files], "source": "start"}
    fd = os.open(os.path.join(tmp, "meta.json"), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(json.dumps(meta, indent=2) + "\n")
    os.rename(tmp, os.path.join(d, name))
    return name


# --------------------------------------------------------------------------- commands
def cmd_fresh(a):
    tmpl = load(a.template)
    cfg = copy.deepcopy(tmpl)       # the hooks are registered here, not by the plugin (see the top of this file)
    with_plugin_keys(cfg, a.kit_home)
    os.makedirs(os.path.join(a.agent, ".claude"), exist_ok=True)
    write_atomic(os.path.join(a.agent, SETTINGS), render(cfg))


def record_is_current(state_path, cfg, before):
    """True when plugin-move.json already describes the move this call would make: it is there, and either settings.json is
    already moved or still holds the bytes the record was made from (a crash between the two writes). A record is never
    replaced by a later up: it holds the ORIGINAL file, and a second up only sees the already-moved one."""
    try:
        with open(state_path, encoding="utf-8") as fh:
            st = json.load(fh)
    except Exception:
        return False
    if MARKETPLACE in (cfg.get("extraKnownMarketplaces") or {}):
        return True
    if before is None:
        return not st.get("settings_existed")
    return st.get("original_sha256") == sha(before)


def cmd_to_plugin(a):
    agent = os.path.abspath(a.agent)
    path = os.path.join(agent, SETTINGS)
    state_path = os.path.join(agent, STATE_DIR, STATE_FILE)
    if os.path.exists(path):
        cfg = load(path)
        before = open(path, "rb").read()
    else:
        cfg, before = {}, None
    new = copy.deepcopy(cfg)
    try:
        local = load(os.path.join(agent, ".claude", "settings.local.json"))
    except (OSError, ValueError, SystemExit):       # none, or one Claude Code can't read either
        local = {}
    removed = drop_retired_hooks(new, a.release)    # before the move, which would copy a changed one's script to custom/, or stop at it
    rewritten, stuck = move_owner_hooks(new, local, agent, a.release)
    if stuck:
        ways = []
        if any(SAYS not in s for s in stuck):
            ways.append("Make a folder my-hooks in your agent folder, move the named files into it together with every helper file they "
                        "use, and write the new place in the settings file and in any script that names them. Copy Talos's own files "
                        "(their names start with _talos_) there too, never move them. Then test each check by having it refuse something once.")
        if any(SAYS in s for s in stuck):
            ways.append("Where a command only says the word hooks or scripts, reword the command.")
        raise SystemExit("plugin-move: stopped, nothing was changed. The update moves your own files out of hooks/ and scripts/, and these "
                         "might stop working without a word: %s. %s Then run the update again. Your agent can do this for you."
                         % ("; ".join(stuck), " ".join(ways)))
    prev = with_plugin_keys(new, a.kit_home)
    if a.check:                                             # the migration asks first, then copies the owner's files, then writes
        return
    if before is not None and new == cfg:
        print("plugin-move: settings.json already names the plugin and has no owner commands to move; unchanged")
        return
    name = save_last_good(agent)
    if name:
        print("plugin-move: saved the current setup in the restore-last-good store (version %s)" % name)
    else:
        print("plugin-move: the restore-last-good store is not reachable here; the .bak next to settings.json is the saved copy")
    after = render(new)
    if before is not None:
        backup(path, a.migration)
    else:
        print("migrate: %s creates %s (outside the Talos zone)" % (a.migration, SETTINGS))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    # The record first (atomic), then settings.json: a crash between the two leaves a record of a move that has not happened,
    # which the re-run recognises (record_is_current), never a moved settings.json that nothing can undo.
    if not record_is_current(state_path, cfg, before):
        os.makedirs(os.path.dirname(state_path), exist_ok=True)
        write_atomic(state_path, (json.dumps({
            "v": 1, "migration": a.migration, "settings_existed": before is not None,
            "original_sha256": sha(before) if before is not None else None, "after_sha256": sha(after),
            "removed_hooks": removed, "rewritten_hooks": rewritten, "previous": prev}, indent=2) + "\n").encode("utf-8"))
    write_atomic(path, after, os.stat(path).st_mode & 0o777 if before is not None else None)
    print("plugin-move: settings.json: moved %d owner command%s to custom/, added the %s marketplace and enabled %s" % (
        len(rewritten), "" if len(rewritten) == 1 else "s", MARKETPLACE, PLUGIN_KEY))
    for event, h in hooks_of(removed):
        print("plugin-move: settings.json: %s: Talos's own %s hook is out: this release no longer has it%s" % (
            event, retired_script(h, a.release) or _kit_script(h), was_line(h)))


def cmd_from_plugin(a):
    agent = os.path.abspath(a.agent)
    path = os.path.join(agent, SETTINGS)
    state_path = os.path.join(agent, STATE_DIR, STATE_FILE)
    if not os.path.exists(state_path):
        print("plugin-move: no record of a plugin-move in %s; settings.json left as it is" % STATE_DIR)
        return
    st = json.load(open(state_path, encoding="utf-8"))
    mig = a.migration
    if os.path.exists(path):
        cur = open(path, "rb").read()
        if st.get("settings_existed") and sha(cur) == st["original_sha256"]:
            # A re-run after a crash between writing the original bytes back and removing the record (the migration removes it
            # next). The file is already right: do not parse and re-render it (that changes its bytes), and say what is true.
            print("plugin-move: settings.json is already back to its original bytes; nothing to do")
            return
        if sha(cur) == st["after_sha256"] and st.get("settings_existed"):
            bak = "%s.bak-%s" % (path, st["migration"])
            if os.path.exists(bak) and sha(open(bak, "rb").read()) == st["original_sha256"]:
                backup(path, mig, "-down")
                write_atomic(path, open(bak, "rb").read(), os.stat(path).st_mode & 0o777)
                print("plugin-move: settings.json is back to its original bytes")
                return
        cfg = json.loads(cur.decode("utf-8"))
        backup(path, mig, "-down")
        restore_kit_hooks(cfg, st.get("removed_hooks") or [], st.get("rewritten_hooks") or [])
        without_plugin_keys(cfg, st["previous"])
        if not st.get("settings_existed") and not cfg:
            os.remove(path)
            print("plugin-move: removed the settings.json the move had created")
        else:
            write_atomic(path, render(cfg), os.stat(path).st_mode & 0o777)
            print("plugin-move: settings.json had changed since the move, so only Talos's own changes were undone")
    else:
        print("plugin-move: settings.json is gone; nothing to restore")


# --------------------------------------------------------------------------- reconcile: each release's hook list (R2-6)
# Matchers an earlier kit gave a hook that has another one now: a hook still under one of these is moved, not registered a second time.
OLD_MATCHERS = {
    ("PreToolUse", "pre-tool-guard.py"): {"Bash"},
    ("Notification", "notification-relay.py"): {"idle_prompt|elicitation_dialog"},
    ("PostToolUse", "channel-debt.py"): {"mcp__plugin_telegram_telegram__reply|mcp__plugin_imessage_imessage__reply|mcp__talos-app__reply|Bash",
                                         "mcp__plugin_imessage_imessage__reply|mcp__talos-app__reply|Bash"},
    ("PostToolUse", "hands-free.py"): {"mcp__plugin_telegram_telegram__reply|mcp__plugin_imessage_imessage__reply|mcp__talos-app__reply"},
}
KIT_HOOK = re.compile(r"\$\{?CLAUDE_PROJECT_DIR\}?\"?/hooks/([A-Za-z0-9_.-]+\.(?:py|sh))")


def _kit_script(hook):
    cmd = hook.get("command") if isinstance(hook, dict) else None
    m = KIT_HOOK.search(cmd) if isinstance(cmd, str) else None
    return m.group(1) if m else None


def flat_hooks(hooks, ref=None):
    """[(key, entry, index, hook)] for every hook command that runs a kit script; key = (event, matcher, script, nth). With `ref`
    (hook_ref_re): only the commands that name such a script in another spelling than the kit's own (~/agent/hooks/x)."""
    out, seen = [], {}
    for event, entries in (hooks.items() if isinstance(hooks, dict) else []):
        for entry in entries if isinstance(entries, list) else []:
            hl = entry.get("hooks") if isinstance(entry, dict) else None
            for i, h in enumerate(hl if isinstance(hl, list) else []):
                script = _kit_script(h)
                if ref:
                    names = [m.group("name") for m in ref.finditer(str(h.get("command")))] if script is None and isinstance(h, dict) else []
                    script = next((n[len("hooks/"):] for n in names if n.startswith("hooks/")), None)
                if script is None:
                    continue
                base = (event, entry.get("matcher"), script)
                n = seen.get(base, 0)
                seen[base] = n + 1
                out.append((base + (n,), entry, i, h))
    return out


def shipped_by_kit(hook):
    """True when the hook's (or status line's) command is exactly one an earlier kit shipped, so not the owner's own."""
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "_settings_old_commands.json"), encoding="utf-8") as fh:
        d = json.load(fh)
    cmd = hook.get("command", "")
    return cmd in d["hooks"] + d["statusLine"] or hashlib.sha256(cmd.encode("utf-8", "surrogatepass")).hexdigest() in d["hooks_sha256"]


def reconcile_hooks(cfg, old_hooks, new_hooks, agent=None):
    """Make the kit's hook entries in cfg match `new_hooks` (the release's template), three-way against `old_hooks` (the release
    the agent ran until now). Only hook commands that run a kit script ($CLAUDE_PROJECT_DIR/hooks/<name>) are ever touched.
      * in the new list, not in the file:    added, unless the old list had it (the owner removed it: stays removed)
      * in both, same command:               nothing
      * in both, file still equals the old:  command replaced by the new one (renamed, new flags)
      * in both, file differs from the old:  the owner edited it: kept, reported
      * in the old list, not in the new:     removed, unless the file differs from the old one (the owner edited it: kept)
    `old_hooks` None: the old release is not known, so nobody can tell a hook the owner removed from one they never had: every missing one is
    added. One that is there as an earlier kit shipped it gets today's command and matcher. One whose command or matcher may be the owner's
    stays as it is and is named; if it is under another matcher, today's is added only for the tools it does not cover, so none runs twice.
    Replacing a command changes `command` only: the owner's other fields (a timeout) stay, and those that can switch the hook off for some
    calls (`async`, `if`) are named. With `agent`, a hook written with another path to the same script counts as there, too.
    Returns the report lines; cfg is changed in place."""
    lines, touched, unknown = [], set(), old_hooks is None
    old = {k: h for k, _, _, h in flat_hooks(old_hooks)}
    new_flat = flat_hooks(new_hooks)
    new = {k: h for k, _, _, h in new_flat}
    order = [k for k, _, _, _ in new_flat]
    have = {k: (e, i, h) for k, e, i, h in flat_hooks(cfg.get("hooks"))}
    respelled = {k: (e, i, h) for k, e, i, h in flat_hooks(cfg.get("hooks"), hook_ref_re(agent))} if agent else {}
    if unknown:
        have = {**respelled, **have}
    hooks = cfg.get("hooks")
    if not isinstance(hooks, dict):
        hooks = cfg["hooks"] = {}
    for key, tentry, _, th in new_flat:
        event, matcher, script, _ = key
        said, moved, theirs, left = "added", {}, [], matcher
        for k2, (e2, i2, h2) in have.items() if unknown and key not in have else ():       # the same hook, under another matcher
            if (k2[0], k2[2]) != (event, script) or k2 in new:
                continue
            if k2[1] in (None, "", "*"):        # the owner has it run for everything: never narrowed
                key = k2
            elif k2[1] in OLD_MATCHERS.get((event, script), ()) and (h2.get("command") == th.get("command") or shipped_by_kit(h2)):
                e2["hooks"][i2] = None
                touched.add(event)
                said, moved = "moved to this release's matcher", h2
            else:                               # stays: today's is added only for the tools it does not cover
                theirs.append(str(k2[1]))
                left = "|".join(t for t in (left or "").split("|") if t and t not in str(k2[1]).split("|"))
        # what to do about an entry that stays and may be an older kit's
        fix = ("For today's, delete that entry from .claude/settings.json and the version= line from .talos-version, then run "
               "talos update")
        mine = have[key][2] if key in have else moved
        extra = ", ".join(sorted(f for f in mine if f not in ("command", "timeout") and mine[f] != th.get(f)))
        if unknown and extra:
            lines.append("reconcile: %s %s: your entry also sets %s, which is kept, so this hook may not stop what it should. %s"
                         % (event, script, extra, fix))
        if key in have:
            entry, i, cur = have[key]
            if cur == th or unknown and cur.get("command") == th.get("command"):
                continue
            if key in old and cur == old[key]:
                entry["hooks"][i] = copy.deepcopy(th)
                lines.append("reconcile: %s %s: updated to this release's command" % (event, script))
            elif unknown and shipped_by_kit(cur):
                entry["hooks"][i] = dict(cur, command=th["command"])
                lines.append("reconcile: %s %s: updated to this release's command" % (event, script))
            elif unknown:
                lines.append("reconcile: %s %s: left as it is. Talos can't tell if this command is an older one of its own or your "
                             "change. %s" % (event, script, fix))
            else:
                lines.append("reconcile: %s %s: kept your edit (this release's command differs)" % (event, script))
        elif key in old:
            there = [str(k[1]) for d in (have, respelled) for k in d if (k[0], k[2]) == (event, script) and not (d is have and k in new)]
            if there:
                lines.append("reconcile: %s %s: kept as you have it (under %s)" % (event, script, ", ".join(there)))
            else:
                lines.append("reconcile: %s %s: kept your removal (not put back)" % (event, script))
        else:
            if theirs:
                lines.append("reconcile: %s %s: your entry under %s is left as it is (an older one of Talos's, or your change). %s"
                             % (event, script, ", ".join(theirs), fix))
                if matcher in (None, "", "*"):  # today's runs for everything, theirs for a part: twice there is better than never elsewhere
                    left = matcher
                elif not left:
                    continue
                else:
                    said = "added for %s only" % left
            ne = {k: copy.deepcopy(v) for k, v in tentry.items() if k != "hooks"}
            if theirs and left != matcher:
                ne["matcher"] = left
            ne["hooks"] = [dict(copy.deepcopy(th), **{k: v for k, v in moved.items() if k != "command"})]
            lst = hooks.setdefault(event, [])
            if not isinstance(lst, list):
                lines.append("reconcile: %s is not a list in settings.json; %s was not added" % (event, script))
                continue
            # keep the template's order: before the next kit entry that follows it there, else right after the last one before it, so
            # that a hook put back by an undone update stands again where it stood, ahead of the owner's own
            spot = [next((n for n, e in enumerate(lst) if k[0] == event and k in have and e is have[k][0]), None) for k in order]
            here = order.index(key)
            after = [n for n in spot[here + 1:] if n is not None]
            before = [n for n in spot[:here] if n is not None]
            at = after[0] if after else max(before) + 1 if before else len(lst)
            lst.insert(at, ne)
            have[key] = (ne, 0, ne["hooks"][0])
            lines.append("reconcile: %s %s: %s" % (event, script, said))
    for key, oh in old.items():
        if key in new or key not in have:
            continue
        entry, i, cur = have[key]
        if cur == oh:
            entry["hooks"][i] = None
            touched.add(key[0])
            lines.append("reconcile: %s %s: removed (this release no longer ships it)" % (key[0], key[2]))
        else:
            lines.append("reconcile: %s %s: kept your edit (this release no longer ships it)" % (key[0], key[2]))
    for event in touched:        # only events this call removed something from: drop the entries and events that are now empty
        lst = hooks.get(event)
        if not isinstance(lst, list):
            continue
        for e in lst:
            if isinstance(e, dict) and isinstance(e.get("hooks"), list):
                e["hooks"] = [h for h in e["hooks"] if h is not None]
        hooks[event] = [e for e in lst if not (isinstance(e, dict) and e.get("hooks") == [])]
        if not hooks[event]:
            del hooks[event]
    return lines


def _indent_of(text):
    m = re.search(r"^( +)\S", text, re.M)
    return len(m.group(1)) if m else 2


def release_version_of(release):
    try:
        return open(os.path.join(release, "VERSION"), encoding="utf-8").read().strip() or "unknown"
    except OSError:
        return "unknown"


def template_hooks_of(release):
    p = os.path.join(release, "templates", "dot-claude", "settings.json")
    try:
        with open(p, encoding="utf-8") as fh:
            d = json.load(fh)
        return d.get("hooks") or {}, None
    except FileNotFoundError:
        return {}, "no settings template"
    except ValueError as e:
        return {}, "its settings template is not valid JSON (%s)" % e


def cmd_reconcile(a):
    agent = os.path.abspath(a.agent)
    path = os.path.join(agent, SETTINGS)
    new_hooks, bad = template_hooks_of(a.new_release)
    if bad:
        raise SystemExit("plugin-settings: the new release has %s; nothing was changed" % bad)
    old_hooks, bad = template_hooks_of(a.old_release)
    if bad:         # not on this Mac, or its list cannot be read: not known, which is not the same as "it had none"
        old_hooks = None
    if not a.dry_run:
        place_memory_rules(agent, a.new_release)
    if not os.path.exists(path):
        print("reconcile: there is no settings.json in %s; nothing to reconcile" % agent)
        return
    try:
        raw = open(path, "rb").read()
        cfg = json.loads(raw.decode("utf-8"))
    except ValueError as e:
        raise SystemExit("plugin-settings: %s is not valid JSON (%s); it was left alone" % (path, e))
    if not isinstance(cfg, dict):
        raise SystemExit("plugin-settings: %s is not a JSON object; it was left alone" % path)
    new = copy.deepcopy(cfg)
    # first, so it also covers an old release that is not known and a command an earlier kit shipped
    lines = []
    if os.path.isdir(os.path.join(a.new_release, "hooks")):
        lines = ["reconcile: %s %s: removed (this release no longer ships it)%s" % (event, retired_script(h, a.new_release) or _kit_script(h), was_line(h))
                 for event, h in hooks_of(drop_retired_hooks(new, a.new_release))]
        try:
            local = load(os.path.join(agent, ".claude", "settings.local.json"))
        except (OSError, ValueError, SystemExit):       # none, or one Claude Code can't read either
            local = {}
        theirs = [(event, retired_script(h, a.new_release)) for event, h in hooks_of(drop_retired_hooks(local, a.new_release))]
        theirs = ["reconcile: .claude/settings.local.json (%s) still runs %s, which this release no longer ships. Talos does not change that "
                  "file: take the entry out yourself, or it can stop every message" % t for t in theirs if t[1]]
        lines += theirs
        if not a.dry_run and not theirs:
            drop_retired_records(agent, a.new_release)
    lines += reconcile_hooks(new, old_hooks, new_hooks, agent)
    if cfg.get("disableAllHooks"):
        lines.append("reconcile: your settings.json has disableAllHooks, so none of Talos's safety checks run in this folder. To turn them "
                     "on, delete that line from .claude/settings.json")
    # on a Talos distro an older entry naming the home vendor is moved to root's kit (root's policy blocks any other path)
    mk = (new.get("extraKnownMarketplaces") or {}).get(MARKETPLACE)
    if rooted() and mk is not None and mk != _rooted.market_entry():
        new["extraKnownMarketplaces"][MARKETPLACE] = _rooted.market_entry()
        lines.append("reconcile: talos-local now names root's kit at %s" % _rooted.ROOTED_KIT)
    if new == cfg:
        for l in lines:
            print(l)
        print("reconcile: settings.json already matches this release's hook list")
        return
    for l in lines:
        print(l)
    if a.dry_run:
        print("reconcile: dry run; settings.json was not written")
        return
    mig = a.migration if a.migration != "manual" else "update-%s-to-%s" % (release_version_of(a.old_release), release_version_of(a.new_release))
    name = save_last_good(agent)
    if name:
        print("reconcile: saved the current setup in the restore-last-good store (version %s)" % name)
    backup(path, mig)
    write_atomic(path, (json.dumps(new, indent=_indent_of(raw.decode("utf-8")), ensure_ascii=False) + "\n").encode("utf-8"), os.stat(path).st_mode & 0o777)
    print("reconcile: settings.json hook list now matches release %s" % release_version_of(a.new_release))


def cmd_is_plugin(a):
    p = os.path.join(a.agent, SETTINGS)
    try:
        cfg = load(p)
    except Exception:
        sys.exit(1)
    sys.exit(0 if MARKETPLACE in (cfg.get("extraKnownMarketplaces") or {}) and (cfg.get("enabledPlugins") or {}).get(PLUGIN_KEY) else 1)


def cmd_save_last_good(a):
    name = save_last_good(os.path.abspath(a.agent))
    if name:
        print(name)
    sys.exit(0 if name else 3)


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("cmd", choices=["fresh", "to-plugin", "from-plugin", "is-plugin", "save-last-good", "reconcile"])
    ap.add_argument("--agent", required=True)
    ap.add_argument("--template")
    ap.add_argument("--old-release")
    ap.add_argument("--new-release")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--release")
    ap.add_argument("--kit-home")
    ap.add_argument("--migration", default="manual")
    a = ap.parse_args()
    {"fresh": cmd_fresh, "to-plugin": cmd_to_plugin, "from-plugin": cmd_from_plugin, "is-plugin": cmd_is_plugin,
     "save-last-good": cmd_save_last_good, "reconcile": cmd_reconcile}[a.cmd](a)
    return 0


if __name__ == "__main__":
    sys.exit(main())
