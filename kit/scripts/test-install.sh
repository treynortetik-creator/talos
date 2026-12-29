#!/usr/bin/env bash
# test-install.sh -- dry-run and sandbox-run install.sh / uninstall.sh against a FAKE HOME.
export PYTHONDONTWRITEBYTECODE=1
export TALOS_INSTALL_OS=Darwin # the launchctl shim stands in for launchd, so the Chronos steps run on any system
set -uo pipefail
KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$KIT/scripts/_test-env.sh"
PASS=0; FAIL=0; SKIPS=0
if [ -L "$KIT/scripts" ] || [ -f "$KIT/.claude-plugin/plugin.json" ]; then
  echo "  skip   [shipped kit] every check: this is an installed agent folder or a plugin release, not a kit to install from (run it from a kit copy or the repository)"
  echo "  install: PASS 0 FAIL 0 SKIP 1"; exit 0
fi
if [ "$KIT" = "$(cd "$KIT/.." && pwd)/kit" ] && [ -f "$KIT/../install.sh" ] && [ -d "$KIT/../apps" ]; then SHIPPED=0; else SHIPPED=1; fi
skip(){ SKIPS=$((SKIPS+1)); printf '  skip   [shipped kit] %s\n' "$1"; }
ok(){ PASS=$((PASS+1)); printf '  ok   %s\n' "$1"; }
no(){ FAIL=$((FAIL+1)); printf '  FAIL %s\n' "$1"; [ -n "${2:-}" ] && printf '       %s\n' "$2"; }

SB="$(mktemp -d)" || exit 2
case "$SB" in /*/*) ;; *) echo "suspicious temp dir '$SB'" >&2; exit 2 ;; esac
trap 'for p in $(jobs -p); do kill "$p" 2>/dev/null; done; chmod -R u+w "$SB" 2>/dev/null; rm -rf "$SB"' EXIT   # kit releases are read-only by design
HOME="$SB/home" talos_test_sandbox "$SB"
REALHOME="$HOME"
fresh_home(){ # $1 = name; sets up an empty fake HOME and a launchctl tripwire
  export HOME="$SB/$1"; chmod -R u+w "$HOME" 2>/dev/null; rm -rf "$HOME"; mkdir -p "$HOME/bin" "$HOME/Library/LaunchAgents"
  export XDG_CONFIG_HOME="$HOME/.config"; export CHRONOS_CONFIG="$HOME/.config/chronos/config.json"
  export CHRONOS_LAUNCHAGENTS_DIR="$HOME/Library/LaunchAgents"; export TALOS_VENDOR_DIR="$HOME/.local/share/talos"
  printf '#!/bin/bash\necho "launchctl $*" >> "%s/launchctl.calls"\nexit 1\n' "$SB" > "$HOME/bin/launchctl"; chmod +x "$HOME/bin/launchctl"
  export PATH="$HOME/bin:$ORIGPATH"
}
ORIGPATH="$PATH"
STUB="$KIT/scripts/fixtures/fake-chronos"
if [ "$SHIPPED" = 1 ] || [ ! -d "$STUB" ]; then STUB="$SB/fake-chronos"; talos_fake_chronos "$STUB"
else
  talos_fake_chronos "$SB/fake-chronos-made"
  diff -r "$STUB" "$SB/fake-chronos-made" >/dev/null && ok "the stub Chronos that shipped folders make for themselves is the fixture" || no "talos_fake_chronos (kit/scripts/_test-env.sh) differs from scripts/fixtures/fake-chronos"
fi

part_fresh(){
# ---- 2. a real install with the stub Chronos
fresh_home h2; A="$HOME/agent"
out="$(bash "$KIT/install.sh" --agent-dir "$A" --chronos-path "$STUB" --no-load --notify macos 2>&1)"; rc=$?
[ "$rc" = 0 ] && ok "install.sh exits 0 against the stub Chronos" || no "install.sh exited $rc" "$(printf '%s' "$out" | tail -5)"
{ [ -L "$A/hooks" ] && [ -L "$A/scripts" ] && [ "$(readlink "$A/hooks")" = "$TALOS_VENDOR_DIR/kit/current/talos-kit/hooks" ] && [ ! -e "$A/.claude/agents" ] && [ ! -e "$A/.claude/skills" ]; } \
  && ok "the Talos zone is a plugin: hooks/ and scripts/ are links into the release under \$TALOS_VENDOR_DIR/kit/current, and skills and agents are not copied" || no "plugin layout wrong in the agent folder" "$(ls -la "$A" | grep -E ' hooks| scripts')"
[ -x "$A/hooks/session-start.py" ] && [ -x "$A/install.sh" ] && ok "hooks and scripts are executable" || no "a hook or script lost its executable bit"
grep -q "workspace $A noload=1" "$HOME/.chronos/fake-install.log" 2>/dev/null && ok "Chronos's installer was run with the agent folder as workspace and --no-load" || no "Chronos installer args wrong: $(cat "$HOME/.chronos/fake-install.log" 2>/dev/null)"
python3 - "$HOME/.config/chronos/jobs.json" "$A" <<'PY' && ok "a default install registers the Claude jobs RESTRICTED (tool list, agent folder filled in, no bare Bash)" || no "default install did not register restricted jobs"
import json,sys
d={j["id"]:j for j in json.load(open(sys.argv[1]))}
for i in ("talos-morning-brief","talos-state-sweep"):
    assert d[i]["restricted"] is True and "Bash" not in d[i]["allowed_tools"] and not any("{{" in t for t in d[i]["allowed_tools"]), i
    assert any(sys.argv[2] in t for t in d[i]["allowed_tools"] if t.startswith("Bash(")), i
PY
python3 -c 'import json,shlex,sys; sys.exit(0 if shlex.split(json.load(open(sys.argv[1]))["notify"])[-1].endswith("notify/macos.sh") else 1)' "$CHRONOS_CONFIG" && [ -x "$XDG_CONFIG_HOME/talos/notify/macos.sh" ] \
  && ok "--notify macos installs the wrapper and sets Chronos's notify" || no "notify not wired"
grep -q 'chronos-session-start.py' "$A/.claude/settings.json" && ok "the Chronos session hook is registered in the agent's settings" || no "session hook not registered"
[ -f "$XDG_CONFIG_HOME/talos/chronos-dir" ] && ok "install remembers where Chronos came from (for uninstall)" || no "chronos-dir not recorded"
vi="$(cd "$A" && bash scripts/verify-install.sh 2>&1)"; <<<"$vi" grep -q 'hook parsed' && ok "verify-install.sh parses the installed hook registration" || no "verify-install does not see the hook"
<<<"$vi" grep -q 'enforcement hooks registered' && ! <<<"$vi" grep -q 'registered but the file is missing' \
  && ok "verify-install reports the enforcement hooks as registered, and does not mistake Chronos's own hook for a missing one" || no "verify-install hook note wrong" "$(printf '%s' "$vi" | grep -i hooks)"
<<<"$vi" grep -q 'registered for Bash only' && no "a fresh install is told its pre-tool guard covers Bash only" || ok "a fresh install's pre-tool guard covers the file tools too (no note)"
cp "$A/.claude/settings.json" "$A/.claude/settings.json.keep"
sed -i.bak 's/"matcher": "Bash|Write|Edit|MultiEdit|NotebookEdit"/"matcher": "Bash"/' "$A/.claude/settings.json"; rm -f "$A/.claude/settings.json.bak"
vi2="$(cd "$A" && bash scripts/verify-install.sh 2>&1)"
mv "$A/.claude/settings.json.keep" "$A/.claude/settings.json"
<<<"$vi2" grep -q 'registered for Bash only' && ok "verify-install notes a pre-tool guard registered for Bash only (it does not cover the file tools)" || no "verify-install does not note a Bash-only pre-tool guard"
[ ! -e "$SB/launchctl.calls" ] && ok "launchctl was never called" || no "launchctl WAS called" "$(cat "$SB/launchctl.calls")"

# ---- 3. second install is refused, with the upgrade hint for its layout (the plugin layout: talos update, not upgrade.sh)
out="$(bash "$KIT/install.sh" --agent-dir "$A" --chronos-path "$STUB" --no-load 2>&1)"; rc=$?
{ [ "$rc" != 0 ] && <<<"$out" grep -q 'bin/talos-update" update --agent' && ! <<<"$out" grep -q 'upgrade.sh'; } && ok "re-running install on an installed folder is refused and points at the release's talos-update" || no "second install was not refused with the talos-update hint (rc=$rc)"
}
part_aside(){
# A fresh install can set aside the default folder, including an earlier stamped agent.
fresh_home "earlier agent"
agent="$HOME/talos-agent"
mkdir -p "$agent/notes"
printf 'old\0notes\377' > "$agent/notes/.private"
echo 'version=old' > "$agent/.talos-version"
cp -R "$agent" "$HOME/expected"
out="$(bash "$KIT/install.sh" --no-chronos 2>&1)"; rc=$?
{ [ "$rc" != 0 ] && diff -r "$HOME/expected" "$agent"; } && ok "earlier agent stays in place by default" || no "earlier agent changed or install succeeded"
# Pin the timestamp and occupy its name so the earlier save must survive, too.
printf '#!/bin/sh\nif [ "$1" = "+%%Y%%m%%d-%%H%%M%%S" ]; then echo 20261210-123456; else exec /bin/date "$@"; fi\n' > "$HOME/bin/date"
chmod +x "$HOME/bin/date"
first="$agent-old-20261210-123456"; mkdir "$first"
saved="$first-1"
out="$(bash "$KIT/install.sh" --no-chronos --move-existing-aside --dry-run 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ ! -e "$saved" ] && diff -r "$HOME/expected" "$agent" && ! grep -q '^AGENT_DIR_MOVED_ASIDE=' <<<"$out"; } \
  && ok "dry run leaves the earlier agent in place" || no "dry run mishandled the earlier agent"
out="$(bash "$KIT/install.sh" --no-chronos --move-existing-aside 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ -d "$first" ] && diff -r "$HOME/expected" "$saved" && [ ! -e "$agent/notes/.private" ] \
  && [ -f "$agent/BOOTSTRAP.md" ] && cmp -s "$agent/BOOTSTRAP.md" "$KIT/BOOTSTRAP.md" && grep -q '^version=' "$agent/.talos-version" \
  && grep -Fxq "AGENT_DIR_MOVED_ASIDE=$saved" <<<"$out"; } \
  && ok "saved the earlier agent intact and installed a fresh agent" || no "earlier agent reinstall failed (rc=$rc)" "$out"
}
part_vault(){
# ---- 3c. review fixes: vault safety, idempotent re-runs, flag values, the old default folder
fresh_home h3c; A="$HOME/agent"
mkdir -p "$HOME/work"; ( cd "$HOME/work" && git init -q clone && git -C clone remote add origin https://github.com/someone/talos.git )
out="$(bash "$KIT/install.sh" --agent-dir "$A" --no-chronos --with-vault "$HOME/work/clone/vault" --dry-run 2>&1)"; rc=$?
{ [ "$rc" != 0 ] && <<<"$out" grep -q 'git work tree'; } && ok "a vault inside a git work tree with a GitHub remote is refused" || no "vault inside a GitHub clone was not refused (rc=$rc)" "$(printf '%s' "$out" | tail -2)"
out="$(bash "$KIT/install.sh" --agent-dir "$A" --no-chronos --with-vault "$HOME/work/clone/sub/deeper/vault" --dry-run 2>&1)"; rc=$?
[ "$rc" != 0 ] && ok "so is one in a folder that does not exist yet under it" || no "nested path under a GitHub clone accepted"
# ---- 6d. --with-vault: a private vault, validated first, never inside the agent or on synced storage (S2)
fresh_home h6d
out="$(bash "$KIT/install.sh" --agent-dir "$HOME/agent" --no-chronos --with-vault "$HOME/private-vault" --dry-run 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && <<<"$out" grep -q 'private-vault' && [ ! -e "$HOME/private-vault" ] && [ ! -e "$HOME/agent" ]; } && ok "--with-vault --dry-run prints the plan and creates nothing" || no "vault dry-run wrong (rc=$rc)" "$(printf '%s' "$out" | tail -4)"
out="$(bash "$KIT/install.sh" --agent-dir "$HOME/agent" --no-chronos --with-vault "$HOME/private-vault" 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ -f "$HOME/private-vault/CLAUDE.md" ] && [ -f "$HOME/private-vault/_guard-terms.txt" ] && [ ! -e "$HOME/private-vault/_guard-terms.txt.example" ] \
  && [ "$(cat "$XDG_CONFIG_HOME/talos/vault-dir")" = "$HOME/private-vault" ] && <<<"$out" grep -q '## Personal vault'; } \
  && ok "--with-vault copies the vault template, records its path, and prints the block to add to CLAUDE.md" || no "vault install wrong (rc=$rc)" "$(printf '%s' "$out" | tail -5)"
mode="$(stat -c %a "$HOME/private-vault" 2>/dev/null || stat -f %Lp "$HOME/private-vault")"; [ "$mode" = 700 ] && ok "the vault folder is mode 700" || no "vault mode is $mode"
A="$HOME/agent"; V="$HOME/private-vault"
echo "keep me" > "$V/note.md"
out="$(bash "$KIT/install.sh" --agent-dir "$A" --no-chronos --with-vault "$V" --add-to-existing 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ "$(cat "$V/note.md")" = "keep me" ] && <<<"$out" grep -q 'already made by this installer'; } && ok "a vault this installer made is recognised on a re-run: skipped, nothing overwritten" || no "re-run with the same vault failed (rc=$rc)" "$(printf '%s' "$out" | tail -3)"
rm -f "$XDG_CONFIG_HOME/talos/vault-dir"
out="$(bash "$KIT/install.sh" --agent-dir "$A" --no-chronos --with-vault "$V" --add-to-existing 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ "$(cat "$XDG_CONFIG_HOME/talos/vault-dir" 2>/dev/null)" = "$V" ]; } && ok "a vault found only by its marker is recorded again (vault-dir restored; the guard hooks need it)" || no "vault-dir not restored (rc=$rc)" "$(cat "$XDG_CONFIG_HOME/talos/vault-dir" 2>&1)"
fresh_home h6e
bash "$KIT/install.sh" --agent-dir "$HOME/agent" --no-chronos --with-vault "$HOME/agent/vault" >/dev/null 2>&1 && no "vault allowed inside the agent folder" || ok "--with-vault inside the agent folder is refused"
bash "$KIT/install.sh" --agent-dir "$HOME/agent2" --no-chronos --with-vault "$HOME/Google Drive/vault" >/dev/null 2>&1 && no "vault allowed on synced storage" || ok "--with-vault on synced storage is refused"
mkdir -p "$HOME/occupied"; echo x > "$HOME/occupied/f"; bash "$KIT/install.sh" --agent-dir "$HOME/agent3" --no-chronos --with-vault "$HOME/occupied" >/dev/null 2>&1 && no "vault allowed into a non-empty folder" || ok "--with-vault into a non-empty folder is refused"
[ ! -e "$HOME/agent2" ] && [ ! -e "$HOME/agent3" ] && ok "a refused vault leaves no half-installed agent behind" || no "agent folder created despite a refused vault"
mkdir -p "$HOME/Documents"; bash "$KIT/install.sh" --agent-dir "$HOME/agent4" --no-chronos --with-vault "$HOME/Documents/vault" >/dev/null 2>&1 && no "vault allowed under ~/Documents" || ok "--with-vault under ~/Documents (iCloud may sync it) is refused"
}
part_owners_chronos(){
# ---- 3e. the owner's own Chronos is left alone by a DIRECT kit call too (no root installer in front of it; launchctl may be asked, never told)
fresh_home "h3eotherpath"; A="$HOME/agent"
bash "$KIT/install.sh" --agent-dir "$A" --no-chronos >/dev/null 2>&1 || no "(setup) 3e otherpath agent install failed"
mkdir -p "$HOME/.config/chronos" "$HOME/.config/talos"
printf '{"workspace": "/somewhere/else", "notify": ""}\n' > "$CHRONOS_CONFIG"
printf '[{"id": "mine", "enabled": true}]\n' > "$HOME/.config/chronos/jobs.json"
mkdir -p "$HOME/mychronos"; printf '%s\n' "$HOME/mychronos" > "$HOME/.config/talos/chronos-dir"
b_cfg="$(cat "$CHRONOS_CONFIG")"; b_jobs="$(cat "$HOME/.config/chronos/jobs.json")"; b_rec="$(cat "$HOME/.config/talos/chronos-dir" 2>/dev/null || echo none)"
out="$(bash "$KIT/install.sh" --agent-dir "$A" --add-to-existing 2>&1)"; rc=$?
a_rec="$(cat "$HOME/.config/talos/chronos-dir" 2>/dev/null || echo none)"
{ [ "$rc" = 0 ] && [ "$(cat "$CHRONOS_CONFIG")" = "$b_cfg" ] && [ "$(cat "$HOME/.config/chronos/jobs.json")" = "$b_jobs" ] && [ "$a_rec" = "$b_rec" ] \
  && ! grep -q 'chronos-session-start' "$A/.claude/settings.json" && ! grep -Eqsv '^launchctl print(-disabled)? ' "$SB/launchctl.calls"; } \
  && ok "a direct kit call over a Chronos of the owner's (otherpath): no jobs, no hook, no move, config and record as they were" || no "a direct kit call changed the owner's Chronos (otherpath, rc=$rc)" "$(printf '%s' "$out" | tail -4)"
# ---- 3g. the guard fails closed: a kit without the shared rule next to it leaves an existing Chronos alone
rm -f "$HOME/.config/talos/chronos-dir"
mkdir -p "$SB/repo2"; talos_copy_kit "$KIT" "$SB/repo2/kit"
[ "$SHIPPED" = 1 ] || { mkdir -p "$SB/repo2/apps"; cp -R "$KIT/../apps/chronos" "$SB/repo2/apps/chronos"; }   # a shipped kit has no apps/chronos beside it
rm -f "$SB/repo2/kit/scripts/install-chronos-scope.sh"   # no kit/scripts/install-chronos-scope.sh there
mkdir -p "$HOME/.config/chronos"; printf '{"workspace": "/somewhere/else", "notify": ""}\n' > "$CHRONOS_CONFIG"
printf '[{"id": "mine", "enabled": true}]\n' > "$HOME/.config/chronos/jobs.json"; b_jobs="$(cat "$HOME/.config/chronos/jobs.json")"
out="$(bash "$SB/repo2/kit/install.sh" --agent-dir "$A" --add-to-existing 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ "$(cat "$HOME/.config/chronos/jobs.json")" = "$b_jobs" ] && ! grep -q 'chronos-session-start' "$A/.claude/settings.json" && <<<"$out" grep -q 'left alone'; } \
  && ok "without the shared rule beside it the kit fails closed: an existing Chronos is left alone" || no "the kit touched a Chronos with no scope rule to ask (rc=$rc)" "$(printf '%s' "$out" | tail -3)"
}
part_refusals(){
# ---- 4. other refusals
fresh_home h3
mkdir -p "$HOME/full"; echo x > "$HOME/full/mine.txt"
bash "$KIT/install.sh" --agent-dir "$HOME/full" --no-chronos >/dev/null 2>&1 && no "installed into a non-empty folder" || ok "refuses a non-empty folder"
bash "$KIT/install.sh" --agent-dir "$KIT/inside" --no-chronos >/dev/null 2>&1 && no "installed inside the kit" || ok "refuses an agent folder inside the kit"
bash "$KIT/install.sh" --agent-dir "$HOME/Google Drive/agent" --no-chronos >/dev/null 2>&1 && no "installed into a Google Drive path" || ok "refuses a cloud-synced path"
mkdir -p "$HOME/Documents"
bash "$KIT/install.sh" --agent-dir "$HOME/Documents/agent" --chronos-path "$STUB" --no-load >/dev/null 2>&1 && no "installed into ~/Documents with Chronos on" || ok "refuses ~/Documents when Chronos is on (macOS privacy rules)"
}
part_uv(){
# ---- 6c1. memory/setup.sh on a Mac with no Python 3.10+ fetches a pinned uv into a Talos-owned folder (no network here: a fake curl,
if /usr/bin/python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null; then
  echo "skip uv fetch: /usr/bin/python3 is 3.10 or newer"
  SKIPS=$((SKIPS + 1))
else
  uvfetch_home(){ # $1 = name; $2 = uname -s answer; a fake curl, uname and sysctl first on PATH, and no uv anywhere
    fresh_home "$1"; export FAKE_UNAME_S="$2" FAKE_UNAME_M=arm64 FAKE_SYSCTL=1 FAKE_CURL_RC=0 FAKE_TARBALL="$SB/uv-fake.tar.gz"; rm -rf "${SB:?}/tmp"; mkdir -p "$SB/tmp"
    printf '#!/bin/bash\necho "curl $*" >> "%s/curl.calls"\n[ "$FAKE_CURL_RC" = 0 ] || exit "$FAKE_CURL_RC"\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && { cp "$FAKE_TARBALL" "$2"; exit 0; }; shift; done\nexit 2\n' "$HOME" > "$HOME/bin/curl"
    printf '#!/bin/bash\ncase "$1" in -s) echo "$FAKE_UNAME_S" ;; -m) echo "$FAKE_UNAME_M" ;; *) exec /usr/bin/uname "$@" ;; esac\n' > "$HOME/bin/uname"
    printf '#!/bin/bash\n[ "$2" = hw.optional.arm64 ] && { echo "$FAKE_SYSCTL"; exit 0; }\nexec /usr/sbin/sysctl "$@"\n' > "$HOME/bin/sysctl"
    chmod +x "$HOME/bin/curl" "$HOME/bin/uname" "$HOME/bin/sysctl"
  }
  uvfetch_env(){ PATH="$HOME/bin:/usr/bin:/bin" TMPDIR="$SB/tmp" env -u TALOS_MEMSEARCH_NO_UV_FETCH "$@"; }
  uvfetch_run(){ uvfetch_env "$@" bash "$KIT/scripts/memory/setup.sh" --agent-dir "$KIT" --no-index --no-job 2>&1; }
  UVD=".local/share/talos/uv/0.13.8"
  mkdir -p "$SB/uvpack/uv-aarch64-apple-darwin"
  cat > "$SB/uvpack/uv-aarch64-apple-darwin/uv" <<'FAKEUV'
#!/bin/bash
echo "uv $*" >> "$HOME/uv.calls"
case "$1" in
  --version) echo "uv 0.13.8 (3d97a6aad 2026-11-12 aarch64-apple-darwin)"; exit 0 ;;  # the real uv's format
  venv) seed=0; for a in "$@"; do [ "$a" = --seed ] && seed=1; last="$a"; done
        mkdir -p "$last/bin"; [ "$seed" = 1 ] && : > "$last/.seeded"
        printf '#!/bin/bash\ncase "$1 $2" in "-m pip") [ -f "$(dirname "$0")/../.seeded" ] && exit 0; echo "No module named pip" >&2; exit 1 ;; esac\nexit 0\n' > "$last/bin/python"
        chmod +x "$last/bin/python"; exit 0 ;;
esac
exit 1
FAKEUV
  cp "$SB/uvpack/uv-aarch64-apple-darwin/uv" "$SB/uvpack/uv-aarch64-apple-darwin/uvx"
  ( cd "$SB/uvpack" && tar -czf "$SB/uv-fake.tar.gz" uv-aarch64-apple-darwin )
  GOODSUM="$(shasum -a 256 "$SB/uv-fake.tar.gz" | awk '{print $1}')"
  OVR=(TALOS_UV_TEST_TARBALL="$SB/uv-fake.tar.gz" TALOS_UV_TEST_SHA256="$GOODSUM")
  tmpclean(){ [ -z "$(ls -A "$SB/tmp")" ]; }
  # a) the fetch works: uv and uvx land in the Talos-owned folder (never ~/.local/bin, never PATH), venv made with --seed
  uvfetch_home h6c3a Darwin
  out="$(uvfetch_run "${OVR[@]}")"; rc=$?
  { [ -x "$HOME/$UVD/uv" ] && [ -x "$HOME/$UVD/uvx" ] && [ ! -e "$HOME/.local/bin" ] && <<<"$out" grep -q "uv 0.13.8 fetched into $HOME/$UVD" && <<<"$out" grep -q 'about 30 MB' \
    && grep -q '^uv venv --quiet --seed' "$HOME/uv.calls" && [ ! -e "$HOME/curl.calls" ] && tmpclean && [ "$rc" = 1 ]; } \
    && ok "no Python 3.10+ on a Mac: setup.sh fetches uv into its own folder, calls it by full path, makes the venv with --seed" || no "uv fetch wrong (rc=$rc)" "$(printf '%s' "$out" | tail -5)"
  # b) a checksum that differs: nothing kept, no temp folder, the Python 3.10 message, exit 3
  uvfetch_home h6c3b Darwin
  out="$(uvfetch_run TALOS_UV_TEST_TARBALL="$SB/uv-fake.tar.gz" TALOS_UV_TEST_SHA256=0000000000000000000000000000000000000000000000000000000000000000)"; rc=$?
  { [ "$rc" = 3 ] && [ ! -e "$HOME/.local" ] && tmpclean && <<<"$out" grep -q 'did not match its published checksum: not used' && <<<"$out" grep -q 'Semantic search needs Python 3.10 or newer' && <<<"$out" grep -q 'brew install uv'; } \
    && ok "a uv with the wrong checksum is not kept (no uv, no folder, no temp): the mismatch line, the Python 3.10 message, exit 3" || no "checksum mismatch handled wrong (rc=$rc)" "$(printf '%s' "$out" | tail -6)"
  # c) the download fails (a blocked network): the real path, curl asked for the pinned https URL with the protocol limits
  uvfetch_home h6c3c Darwin; export FAKE_CURL_RC=7
  out="$(uvfetch_run)"; rc=$?
  { [ "$rc" = 3 ] && [ ! -e "$HOME/.local" ] && tmpclean && <<<"$out" grep -q 'could not download uv (network?)' && <<<"$out" grep -q 'Semantic search needs Python 3.10 or newer' \
    && grep -q "proto =https --proto-redir =https --connect-timeout 20 --max-time 180 .*https://github.com/astral-sh/uv/releases/download/0.13.8/uv-aarch64-apple-darwin.tar.gz" "$HOME/curl.calls"; } \
    && ok "a failed uv download says so, then the Python 3.10 message, exit 3, no temp folder; curl is https-only with timeouts" || no "download failure handled wrong (rc=$rc)" "$(printf '%s' "$out" | tail -6)"
  # f) a user's own ~/.local/bin/uv is neither used nor touched (it is not on PATH here); the Talos-owned one is fetched
  uvfetch_home h6c3f Darwin; mkdir -p "$HOME/.local/bin"; printf '#!/bin/bash\necho "mine $*" >> "$HOME/uv.calls"\nexit 1\n' > "$HOME/.local/bin/uv"; chmod +x "$HOME/.local/bin/uv"
  before="$(cksum < "$HOME/.local/bin/uv")"
  out="$(uvfetch_run "${OVR[@]}")"; rc=$?
  { [ "$(cksum < "$HOME/.local/bin/uv")" = "$before" ] && [ -x "$HOME/$UVD/uv" ] && ! grep -q '^mine' "$HOME/uv.calls"; } \
    && ok "a uv in ~/.local/bin is left alone and not trusted: setup.sh fetches its own" || no "~/.local/bin/uv used or changed (rc=$rc)" "$(printf '%s' "$out" | tail -4)"
  # i) the test override is honoured ONLY inside the sandbox: with no sandbox variable, or a tarball outside it, the real
  #    download runs, and the pinned sum rejects the fake
  uvfetch_home h6c3i Darwin
  out="$(uvfetch_run "${OVR[@]}" TALOS_TEST_SANDBOX=)"; rc=$?
  { [ "$rc" = 3 ] && [ ! -e "$HOME/.local" ] && tmpclean && [ -e "$HOME/curl.calls" ] && <<<"$out" grep -q 'did not match its published checksum'; } \
    && ok "the test tarball is ignored without the sandbox variable: the real download runs and its pinned sum rejects the fake" || no "override honoured outside a sandbox (rc=$rc)" "$(printf '%s' "$out" | tail -4)"
  OUTSIDE="$(mktemp -d)"; cp "$SB/uv-fake.tar.gz" "$OUTSIDE/"
  uvfetch_home h6c3j Darwin
  out="$(uvfetch_run TALOS_UV_TEST_TARBALL="$OUTSIDE/uv-fake.tar.gz" TALOS_UV_TEST_SHA256="$GOODSUM")"; rc=$?
  { [ "$rc" = 3 ] && [ ! -e "$HOME/.local" ] && [ -e "$HOME/curl.calls" ]; } && ok "a test tarball outside the sandbox is ignored" || no "outside tarball honoured (rc=$rc)" "$(printf '%s' "$out" | tail -4)"
  # a link inside the sandbox pointing at that outside tarball, and a sandbox folder that does not exist, are ignored too
  ln -s "$OUTSIDE/uv-fake.tar.gz" "$SB/uv-link.tar.gz"
  uvfetch_home h6c3j2 Darwin
  out="$(uvfetch_run TALOS_UV_TEST_TARBALL="$SB/uv-link.tar.gz" TALOS_UV_TEST_SHA256="$GOODSUM")"; rc=$?
  { [ "$rc" = 3 ] && [ -e "$HOME/curl.calls" ]; } && ok "a test tarball that is a link (to outside the sandbox) is ignored" || no "linked tarball honoured (rc=$rc)" "$(printf '%s' "$out" | tail -4)"
  rm -f "$SB/uv-link.tar.gz"
  uvfetch_home h6c3j3 Darwin
  out="$(uvfetch_run TALOS_UV_TEST_TARBALL="$OUTSIDE/uv-fake.tar.gz" TALOS_UV_TEST_SHA256="$GOODSUM" TALOS_TEST_SANDBOX=/nonexistent-talos-sandbox)"; rc=$?
  { [ "$rc" = 3 ] && [ -e "$HOME/curl.calls" ]; } && ok "a sandbox folder that does not exist widens nothing: the tarball is ignored" || no "missing sandbox widened the override (rc=$rc)" "$(printf '%s' "$out" | tail -4)"
  rm -rf "${OUTSIDE:?}"
  uvfetch_home h6c3k Darwin
  out="$(uvfetch_run)"; rc=$?
  { [ "$rc" = 3 ] && [ ! -e "$HOME/.local" ] && tmpclean && <<<"$out" grep -q 'did not match its published checksum'; } \
    && ok "with no override the pinned sum rejects a fake tarball" || no "fake tarball accepted with no override (rc=$rc)" "$(printf '%s' "$out" | tail -4)"
  unset FAKE_UNAME_S FAKE_UNAME_M FAKE_SYSCTL FAKE_CURL_RC FAKE_TARBALL
fi
}
part_pointer(){
# ---- 6f. --global-pointer: an opt-in block in ~/.claude/CLAUDE.md, removed again by uninstall, nothing else touched (S7)
fresh_home h6g; mkdir -p "$HOME/.claude"; printf '# My global rules\n\n- be brief\n' > "$HOME/.claude/CLAUDE.md"; cp "$HOME/.claude/CLAUDE.md" "$SB/global.orig"
out="$(bash "$KIT/install.sh" --agent-dir "$HOME/agent" --no-chronos --global-pointer --dry-run 2>&1)"
{ [ "$(cat "$HOME/.claude/CLAUDE.md")" = "$(cat "$SB/global.orig")" ] && <<<"$out" grep -q 'TALOS-POINTER:BEGIN'; } && ok "--global-pointer --dry-run shows the block and changes nothing" || no "global-pointer dry-run wrong"
bash "$KIT/install.sh" --agent-dir "$HOME/agent" --no-chronos --global-pointer >/dev/null 2>&1
{ grep -q "recall.py" "$HOME/.claude/CLAUDE.md" && grep -q "$HOME/agent" "$HOME/.claude/CLAUDE.md" && grep -q 'be brief' "$HOME/.claude/CLAUDE.md" && [ -f "$HOME/.claude/CLAUDE.md.bak-before-talos" ]; } \
  && ok "--global-pointer appends one marked block (agent path, recall command), keeps the user's lines, backs the file up first" || no "global block wrong"
python3 "$KIT/scripts/global-pointer.py" add --agent-dir "$HOME/agent" >/dev/null 2>&1
[ "$(grep -c 'TALOS-POINTER:BEGIN' "$HOME/.claude/CLAUDE.md")" = 1 ] && ok "adding it twice leaves exactly one block" || no "block duplicated"
bash "$HOME/agent/uninstall.sh" --agent-dir "$HOME/agent" >/dev/null 2>&1
{ [ "$(cat "$HOME/.claude/CLAUDE.md")" = "$(cat "$SB/global.orig")" ]; } && ok "uninstall removes exactly the block: the global file is byte-identical to before" || no "uninstall left the file different" "$(diff "$SB/global.orig" "$HOME/.claude/CLAUDE.md")"
printf '<!-- TALOS-POINTER:BEGIN -->\nhalf\n' > "$HOME/.claude/CLAUDE.md"; python3 "$KIT/scripts/global-pointer.py" add --agent-dir "$HOME/agent" >/dev/null 2>&1 && no "unbalanced markers were overwritten" || ok "unbalanced markers are refused and the file is left alone"
out="$(python3 "$KIT/scripts/global-pointer.py" remove 2>&1)"; rc=$?
{ [ "$rc" != 0 ] && <<<"$out" grep -q 'nothing was removed' && grep -q 'half' "$HOME/.claude/CLAUDE.md"; } && ok "remove with a BEGIN marker but no END says so (exit 1) instead of claiming it removed a block" || no "false removal message (rc=$rc)" "$out"
# a symlinked global CLAUDE.md (a dotfiles repo) stays a symlink; the real file is what changes
mkdir -p "$HOME/dotfiles"; printf '# dotfiles global\n' > "$HOME/dotfiles/CLAUDE.md"; rm -f "$HOME/.claude/CLAUDE.md"; ln -s "$HOME/dotfiles/CLAUDE.md" "$HOME/.claude/CLAUDE.md"
python3 "$KIT/scripts/global-pointer.py" add --agent-dir "$HOME/agent" >/dev/null 2>&1
{ [ -L "$HOME/.claude/CLAUDE.md" ] && grep -q 'TALOS-POINTER:BEGIN' "$HOME/dotfiles/CLAUDE.md"; } && ok "a symlinked ~/.claude/CLAUDE.md stays a symlink and the real file gets the block" || no "symlink replaced by a regular file"
python3 "$KIT/scripts/global-pointer.py" remove >/dev/null 2>&1
{ [ -L "$HOME/.claude/CLAUDE.md" ] && [ "$(cat "$HOME/dotfiles/CLAUDE.md")" = "# dotfiles global" ]; } && ok "remove through a symlink restores the real file and keeps the link" || no "symlink or content wrong after remove" "$(cat "$HOME/dotfiles/CLAUDE.md")"
}
part_uninstall(){
# ---- 7b. uninstall deletes ONLY the names the kit writes in ~/.config/talos; everything else survives (K0, R1-2)
pty(){ local typed="$1"; shift
  python3 "$KIT/scripts/fixtures/tty-run.py" --timeout 60 --send "$typed" -- "$@"; }
plant(){ # the user's own entries, which the kit never wrote
  T="$XDG_CONFIG_HOME/talos"
  mkdir -p "$T/app" "$T/secrets" "$T/browser/profile/Default" "$T/voice" "$T/mystery-dir"
  echo '{}' > "$T/app/state.json"; echo 'rules: []' > "$T/action-rules.yaml"; echo '{"name":"Example"}' > "$T/brand.json"
  echo 'example-not-a-real-token' > "$T/secrets/api.txt"; echo cookie > "$T/browser/profile/Default/Cookies"
  echo wav > "$T/voice/me.wav"; echo keep > "$T/mystery-dir/x"; echo keep > "$T/notes.txt"
  echo '{"chat_id": 1}' > "$T/telegram.json"; echo 'TOKEN=example' > "$T/notify.env"  # both are legacy files from older kit versions
}
survivors(){ local bad=""; for f in secrets/api.txt browser/profile/Default/Cookies voice/me.wav mystery-dir/x notes.txt; do [ -f "$XDG_CONFIG_HOME/talos/$f" ] || bad="$bad $f"; done; printf '%s' "$bad"; }
fresh_home h8e; A="$HOME/agent"; mkdir -p "$HOME/.claude"; printf '# global\n' > "$HOME/.claude/CLAUDE.md"
bash "$KIT/install.sh" --agent-dir "$A" --chronos-path "$STUB" --no-load --notify macos --global-pointer >/dev/null 2>&1
plant
snap(){ (cd "$HOME" && find . -path ./bin -prune -o -type f -print0 | sort -z | xargs -0 cksum; find . -path ./bin -prune -o -type l -print) 2>/dev/null; }
snap > "$SB/before.snap"; notify_before="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["notify"])' "$CHRONOS_CONFIG")"
jobs_before="$(python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1]))))' "$HOME/.config/chronos/jobs.json")"
uout="$(pty wrong-word bash "$A/uninstall.sh" --purge-app 2>&1)"; rc=$?
[ "$rc" = 1 ] || no "--purge-app with wrong-word exited $rc (expected 1)" "$uout"
snap > "$SB/after.snap"
notify_after="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["notify"])' "$CHRONOS_CONFIG")"
jobs_after="$(python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1]))))' "$HOME/.config/chronos/jobs.json")"
{ [ -n "$notify_before" ] && [ "$notify_before" = "$notify_after" ]; } && ok "a wrong --purge-app answer leaves Chronos's notify setting alone" || no "notify changed: '$notify_before' -> '$notify_after'"
{ [ "$jobs_before" -gt 0 ] && [ "$jobs_before" = "$jobs_after" ]; } && ok "a wrong --purge-app answer leaves the registered jobs alone ($jobs_after)" || no "jobs changed: $jobs_before -> $jobs_after"
grep -q 'chronos-session-start.py' "$A/.claude/settings.json" && grep -q 'TALOS-POINTER' "$HOME/.claude/CLAUDE.md" && ok "a wrong answer leaves the session hook and the global pointer in place" || no "hook or pointer removed on a wrong answer"
cmp -s "$SB/before.snap" "$SB/after.snap" && <<<"$uout" grep -q 'aborted; nothing removed' && ok "a wrong answer on a pty changes nothing on disk and says so" || no "files changed or no abort message" "$(diff "$SB/before.snap" "$SB/after.snap" | head -5)"
yes purge-app | bash "$A/uninstall.sh" --purge-app --yes >/dev/null 2>&1; rc=$?
{ [ "$rc" != 0 ] && [ -f "$XDG_CONFIG_HOME/talos/app/state.json" ] && [ -f "$XDG_CONFIG_HOME/talos/agent-dir" ]; } && ok "--purge-app with the right word piped in (no terminal) is refused and removes nothing" || no "--purge-app accepted piped input (rc=$rc)"
uout="$(pty purge-app bash "$A/uninstall.sh" --purge-app 2>&1)"; rc=$?
[ "$rc" = 0 ] || no "--purge-app with purge-app exited $rc (expected 0)" "$uout"
{ [ -z "$(survivors)" ] && [ ! -e "$XDG_CONFIG_HOME/talos/app" ] && [ ! -e "$XDG_CONFIG_HOME/talos/action-rules.yaml" ] && [ ! -e "$XDG_CONFIG_HOME/talos/brand.json" ]; } \
  && ok "--purge-app (typed on a pty) removes the app's data but never secrets/, browser/, voice/ or unknown entries" || no "--purge-app deleted unknown entries or kept the app data: missing:$(survivors)" "$(printf '%s' "$uout" | tail -8)"
{ [ -s "$SB/launchctl.calls" ] && ! grep -Eqv '^launchctl print(-disabled)? ' "$SB/launchctl.calls"; } && ok "--purge-app with no Talos login job only asks launchctl, and changes nothing there" || no "launchctl was not asked, or was asked to change something" "$(cat "$SB/launchctl.calls" 2>&1)"
rm -f "$SB/launchctl.calls"
}
part_memory_gone(){
# ---- 7c. --remove-memory-search removes what memory search put there, and keeps what the voice setup shares
fresh_home h7c; DT="$HOME/.local/share/talos"
mkdir -p "$DT/venv/bin" "$DT/models/fastembed" "$DT/models/bge-reranker-v2-m3-int8" "$DT/models/kokoro" "$DT/models/diarization"
: > "$DT/venv/.talos-memory-ok"; : > "$DT/models/ggml-base.en.bin"; : > "$DT/models/kokoro/kokoro-v1.0.onnx"; : > "$DT/models/fastembed/m.onnx"; : > "$DT/models/diarization/d.onnx"
uout="$(bash "$KIT/uninstall.sh" --remove-memory-search --agent-dir "$HOME/none" 2>&1)"; rc=$?
{ [ "$rc" = 0 ] && [ ! -e "$DT/models/fastembed" ] && [ ! -e "$DT/models/bge-reranker-v2-m3-int8" ]; } && ok "remove-memory-search removes the search model and the reranker" || no "search models left (rc=$rc)" "$uout"
{ [ -f "$DT/models/kokoro/kokoro-v1.0.onnx" ] && [ -f "$DT/models/ggml-base.en.bin" ] && [ -f "$DT/models/diarization/d.onnx" ]; } && ok "...and keeps the voice models (Kokoro, whisper, diarization)" || no "voice models were deleted" "$(find "$DT" | sort)"
{ [ -d "$DT/venv" ] && [ ! -e "$DT/venv/.talos-memory-ok" ]; } && ok "...and keeps the shared venv the Kokoro voice uses, with the search marker taken off" || no "the shared venv was deleted or still says search is installed" "$(find "$DT" -maxdepth 2 | sort)"
}
PARTS="fresh aside vault owners_chronos refusals uv pointer uninstall memory_gone"
J="${TALOS_TEST_JOBS:-$(( $(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 6) / 3 ))}"; [ "$J" -ge 2 ] || J=2; [ "$J" -le 6 ] || J=6
for p in $PARTS; do
  while [ "$(jobs -rp | wc -l)" -ge "$J" ]; do sleep 0.1; done
  ( SB="$SB/$p"; mkdir "$SB"; PASS=0; FAIL=0; SKIPS=0; "part_$p"; echo "part done $PASS $FAIL $SKIPS" ) > "$SB/$p.log" 2>&1 &
done
wait
for p in $PARTS; do
  grep -v '^part done ' "$SB/$p.log"
  read -r a b c <<< "$(sed -n 's/^part done //p' "$SB/$p.log")"
  [ -n "${c:-}" ] || { no "part $p ended early" "$(tail -3 "$SB/$p.log")"; continue; }
  [ $((a + b + c)) -gt 0 ] || no "part $p checked nothing"
  PASS=$((PASS + a)); FAIL=$((FAIL + b)); SKIPS=$((SKIPS + c))
done
export HOME="$REALHOME"
echo "  install: PASS $PASS FAIL $FAIL SKIP $SKIPS"
[ "$FAIL" -eq 0 ]
