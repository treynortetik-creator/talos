# Sourced by install.sh and uninstall.sh. bash 3.2 and BSD tools only.
# The one rule for "is this folder the runtime copy install.sh made?" (#2218). install.sh replaces the folders in it and uninstall.sh
# --purge deletes it, so the answer is no unless it is proven: anything unreadable, unknown or merely similar is somebody's own files.
#
# chronos_runtime_ours DIR: returns 0 when DIR may be replaced. Otherwise it prints what is there (words that follow the path) and returns 1.
# Ours is one of:
#   - nothing there, or an empty folder
#   - a folder with the mark install.sh leaves (CHRONOS_COPY_MARK)
#   - a folder where writing that mark was cut short (a full disk leaves it empty or half written), and nothing beside the copied folders
#   - a copy made before there was a mark: Chronos's own main files, and nothing beside the folders install.sh copies
# and never, mark or no mark: a link (install.sh makes none, and what it points at is somewhere else), a git checkout here or anywhere inside
# the copied folders (.git is a file in a worktree or submodule), a Chronos checkout or download (it has install.sh, which a copy never
# has), or a copy with one of its folders swapped for a link or a file. Links in the folders ABOVE it are fine: people keep ~/.local in a
# dotfiles repository.
CHRONOS_COPY_DIRS="bin lib ui hooks examples systemd"
CHRONOS_COPY_MARK=.chronos-copy
CHRONOS_COPY_MARK_LINE="Made by the Chronos installer. It replaces the folders beside this file each time it runs."

# chronos_copy_mark DIR: prints what is under the mark's name: none, whole, cut (install.sh's own words, stopped part-way) or other.
chronos_copy_mark() {
  local mark="$1/$CHRONOS_COPY_MARK" line="" ended=1
  if [ ! -e "$mark" ] && [ ! -L "$mark" ]; then echo none; return 0; fi
  if [ -L "$mark" ] || [ ! -f "$mark" ] || [ ! -r "$mark" ]; then echo other; return 0; fi
  IFS= read -r line < "$mark" || ended=0          # 0: the file stops before the line does
  if [ "$line" = "$CHRONOS_COPY_MARK_LINE" ]; then echo whole; return 0; fi
  if [ ! -s "$mark" ]; then echo cut; return 0; fi
  if [ "$ended" = 0 ] && [ -n "$line" ]; then
    case "$CHRONOS_COPY_MARK_LINE" in "$line"*) echo cut; return 0 ;; esac
  fi
  echo other
}

chronos_runtime_ours() {
  local dir="$1" e n d git names="" count=0 unknown=0 ours=1
  if [ -L "$dir" ]; then printf 'is a link to %s' "$(readlink "$dir" 2>/dev/null)"; return 1; fi
  [ -e "$dir" ] || return 0
  if [ ! -d "$dir" ]; then printf 'is a file, not a folder'; return 1; fi
  if [ -e "$dir/.git" ] || [ -L "$dir/.git" ]; then printf 'is a git checkout of a Chronos you cloned yourself'; return 1; fi
  if [ ! -r "$dir" ] || [ ! -x "$dir" ]; then printf 'is a folder that cannot be read'; return 1; fi
  for e in "$dir"/* "$dir"/.[!.]* "$dir"/..?*; do
    [ -e "$e" ] || [ -L "$e" ] || continue        # a pattern that matched nothing
    n="${e##*/}"
    case "$n" in .DS_Store|.talos-pin) continue ;; esac      # Finder's file, and the one an older Talos Setup left
    count=$((count + 1))
    [ "$count" -gt 5 ] || names="$names${names:+, }$(printf '%q' "$n")"
    case " $CHRONOS_COPY_DIRS $CHRONOS_COPY_MARK " in *" $n "*) ;; *) unknown=1 ;; esac
  done
  [ "$count" != 0 ] || return 0
  [ "$count" -le 5 ] || names="$names, ..."
  case "$(chronos_copy_mark "$dir")" in
    whole) ;;
    cut) [ "$unknown" = 0 ] || ours=0 ;;
    none)
      [ "$unknown" = 0 ] || ours=0
      for n in bin/chronos bin/chronos-tick.sh lib/chronoslib.py; do [ -f "$dir/$n" ] && [ ! -L "$dir/$n" ] || ours=0; done ;;
    *) ours=0 ;;      # a link, a folder or a file with other words under the mark's name is not ours to write over
  esac
  [ ! -e "$dir/install.sh" ] && [ ! -L "$dir/install.sh" ] || ours=0
  for d in $CHRONOS_COPY_DIRS; do
    if [ -L "$dir/$d" ] || { [ -e "$dir/$d" ] && [ ! -d "$dir/$d" ]; }; then ours=0; continue; fi
    [ -d "$dir/$d" ] || continue
    # somebody's checkout inside a copied folder would go with it (at any depth; a folder find cannot read may hold one)
    if ! git="$(find "$dir/$d" -name .git -print 2>/dev/null)"; then printf 'has a folder in it that cannot be read (in %s)' "$d"; return 1; fi
    if [ -n "$git" ]; then git=${git%%$'\n'*}; printf 'has a git checkout in it (%q)' "${git#"$dir/"}"; return 1; fi
  done
  [ "$ours" = 0 ] || return 0
  printf 'is not a copy this installer made (it holds: %s)' "$names"
  return 1
}
