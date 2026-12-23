"""_update_notes.py: what `talos update` tells the owner about a release it installed (its newest changelog entry, a relay that must be updated). Python 3.9,
standard library only."""
import json
import os


def release_notes(release):
    try:
        text = open(os.path.join(release, "CHANGELOG.md"), encoding="utf-8").read().splitlines()
    except OSError:
        return []
    out, seen = [], False
    for line in text:
        if line.startswith("## "):
            if seen:
                break
            seen = True
            out.append(line[3:].strip())
        elif seen and line.strip():
            out.append(line)
        if len(out) > 14:
            out.append("...")
            break
    return out


def relay_note(new_rel, relay_version):
    try:
        need = json.load(open(os.path.join(new_rel, "release.json"), encoding="utf-8")).get("min_relay")
    except (OSError, ValueError):
        need = None
    if not need or not isinstance(need, str):
        return None
    if relay_version and relay_version == need:
        return None
    return ("Relay: this release expects relay %s and yours %s. If it changed the relay, press Update in Railway (the relay is "
            "deployed there, not by this command). The kit update does not wait for it." % (need, relay_version or "is not known here"))
