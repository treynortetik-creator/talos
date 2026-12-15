#!/usr/bin/env python3
"""dream/corrections_switch.py: turns the nightly prose corrections on or off. They are OFF unless the switch file exists.

  python3 scripts/dream/corrections_switch.py status|on|off

The file is <state folder>/dream-corrections.on (the same folder as the seal key: the restricted night job cannot write it, so
nothing the model does can switch corrections on). Settings (nightly cap, folders, frozen rules) are in dream-config.json beside it.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common as C  # noqa: E402


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    cmd = args[0] if args else "status"
    flag = C.corrections_flag()
    if cmd == "on":
        os.makedirs(os.path.dirname(flag), exist_ok=True)
        fd = os.open(flag, os.O_WRONLY | os.O_CREAT, 0o600)
        os.close(fd)
    elif cmd == "off":
        try:
            os.unlink(flag)
        except FileNotFoundError:
            pass
    elif cmd != "status":
        print("usage: corrections_switch.py status|on|off")
        return 2
    print("corrections: %s (at most %d a night)  [%s]" % ("ON" if os.path.isfile(flag) else "off", C.dream_config()["corrections"]["cap"], flag))
    return 0


if __name__ == "__main__":
    sys.exit(main())
