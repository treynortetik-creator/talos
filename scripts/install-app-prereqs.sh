# Sourced by install.sh (not run alone), only when the Mac app is wanted: what its step 1 asks for the app.
#
# tmux_route           prints how to get tmux with no admin password.
# check_app_identity   build-app.sh refuses to build without a signing identity, and that build is the last step, so the question is asked
#                      in step 1 (a dry run too). build-app.sh --check-identity answers it: the rule is the build's own, never a copy.
#                      Nothing is asked when no app would be built (one is installed). Ad hoc is named with its cost and never taken by
#                      itself. It is a real choice for a personal install: what an ad hoc app cannot prove about itself it asks again
#                      (LaunchTrust.swift fails closed), so it costs questions, not protection.
#                      Needs DESKTOP, REPO, AGENT_DIR, and found(), problem(), say() and is_v1_kit() from install.sh.
check_app_identity() {
  local out rc=0 line said
  [ ! -d "$HOME/Applications/Talos.app" ] || return 0
  out="$(bash "$DESKTOP/build-app.sh" --check-identity 2>&1)" || rc=$?
  if [ "$rc" = 0 ]; then
    case "$out" in
      "") ;;
      -) say "   signing identity: ad hoc, as TALOS_SIGN_ID=- asks: macOS forgets the app's permissions (microphone, Desktop folder) after every rebuild, and Talos may ask you to confirm its launch at each start" ;;
      *) say "   found signing identity: $out" ;;
    esac
    return 0
  fi
  # 65 is build-app.sh's "no identity"; any other failure is not an answer to this question, and the build itself reports it
  [ "$rc" = 65 ] || return 0
  said="${out#build-app: stopped before building: }"
  case "$said" in   # by how the refusal starts: the rest can hold what TALOS_SIGN_ID says
    "no signing identity on this Mac"*)
      line="A signing identity for the Mac app: none on this Mac. Make one, once (free; macOS asks for your login password one time): bash $(printf '%q' "$REPO/apps/desktop/scripts/make-signing-identity.sh"). If you can't, sign it ad hoc: put TALOS_SIGN_ID=- in front of the same command (TALOS_SIGN_ID=- ./install.sh ...). That app works, but macOS forgets its permissions (microphone, Desktop folder) after every rebuild, Talos may ask you to confirm its launch at each start, and every later build needs TALOS_SIGN_ID=- again. Or leave the app out: --no-app." ;;
    "TALOS_SIGN_ID names"*)
      line="A signing identity for the Mac app: $said. Correct TALOS_SIGN_ID, or unset it$([ -z "${TALOS_REQUIRE_SIGN_ID:-}" ] || echo " and TALOS_REQUIRE_SIGN_ID") to sign with this Mac's own Talos identity." ;;
    "more than one identity"*) line="A signing identity for the Mac app: $said." ;;
    *) line="A signing identity for the Mac app: $said. Set TALOS_SIGN_ID to that identity's name, or unset TALOS_REQUIRE_SIGN_ID." ;;
  esac
  # a kit 1.x folder is only carried onto this kit by this run, which builds no app: the next run needs the identity
  if is_v1_kit "$AGENT_DIR" || [ -f "$AGENT_DIR/.talos-carry" ]; then say "   note: $line (Needed for the run after this one, which builds the app.)"
  else problem "$line"; fi
}

tmux_route() {
  # micromamba and tmux are pinned. The micromamba binary is the release's own file, checked against the SHA-256 that
  # release publishes (micromamba-<platform>.sha256, mamba-org/micromamba-releases 2.10.0-0), copied here.
    MM_VER=2.10.0-0; TMUX_PIN=3.8_
    case "${TALOS_FORCE_ARCH:-$(uname -m)}" in
      x86_64) MM_PLAT=osx-64; MM_SHA=8421462a1ef1df9f7acd114f9e2a24c1332ce4f4e29f44465b4acb44e2755172 ;;
      *) MM_PLAT=osx-arm64; MM_SHA=c547639f5caf742236641c362746abb4a3505774753ecd08fe341643670c4c01 ;;
    esac
    cat <<EOF

tmux with no admin password (micromamba $MM_VER and conda-forge's tmux $TMUX_PIN, all under ~/.local; about 30 MB; tested on Apple Silicon).
Each line is safe to run again: nothing that is already there is replaced.
  mkdir -p ~/.local/bin ~/.local/talos-tmux-tools
  curl -fsSL -o ~/.local/talos-tmux-tools/micromamba.download https://github.com/mamba-org/micromamba-releases/releases/download/$MM_VER/micromamba-$MM_PLAT
  echo "$MM_SHA  \$HOME/.local/talos-tmux-tools/micromamba.download" | shasum -a 256 -c - && mv ~/.local/talos-tmux-tools/micromamba.download ~/.local/talos-tmux-tools/micromamba && chmod +x ~/.local/talos-tmux-tools/micromamba
  ~/.local/talos-tmux-tools/micromamba create -y -r ~/.local/micromamba -p ~/.local/talos-tmux -c conda-forge --override-channels 'tmux=$TMUX_PIN'
  if [ -e ~/.local/bin/tmux ] || [ -L ~/.local/bin/tmux ]; then echo "~/.local/bin/tmux is already there and was left alone (the Mac app also looks in ~/.local/talos-tmux/bin)"; else ln -s ~/.local/talos-tmux/bin/tmux ~/.local/bin/tmux; fi
  grep -qxF 'export PATH="\$HOME/.local/bin:\$PATH"' ~/.zprofile 2>/dev/null || echo 'export PATH="\$HOME/.local/bin:\$PATH"' >> ~/.zprofile
Then open a new terminal and check: tmux -V
EOF
}
