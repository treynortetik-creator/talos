# The restart test (Linux and WSL)

A machine that runs Talos unattended has to come back from a restart on its own: lingering on, the supervisor and the local
relay up, Main running and not at a sign-in screen, and a TASK sent to it while it was down answered. `talos-app reboot-test`
checks exactly that and writes a report. It never restarts the machine, and it installs and enables nothing: the owner or the
coordinator does the restart, and the one-shot unit is theirs to enable.

The machine's name comes from `TALOS_MACHINE` and nowhere else (the same names as `scripts/talos-machine.sh`); both phases
refuse to run without it. The report is `~/Talos-shared/reviews/reboot-test/<date>-<machine>.json` (`--report-dir D` or
`TALOS_REBOOT_REPORT_DIR` to put it elsewhere).

## Steps, any machine

1. **Before.** In the machine's own shell, with `TALOS_MACHINE` set: `talos-app reboot-test before`. It records the boot id,
   lingering, the units and Main's state in `run/reboot-test.json` under the Talos home, and says anything already wrong.
2. **The unit (once per machine).** `talos-app reboot-test unit > ~/.config/systemd/user/talos-reboot-test.service`, then
   `systemctl --user daemon-reload` and `systemctl --user enable talos-reboot-test.service`. At each boot it runs
   `reboot-test after --if-armed --wait 600`, which does nothing unless `before` armed it, and uses the arming up. Skip the
   unit to run `talos-app reboot-test after` by hand instead. The unit orders itself after `default.target` as well as the
   supervisor and the relay; a copy installed before #2092 lacks that, and systemd then finds an ordering cycle at boot and
   drops the check. Nothing regenerates an installed unit, so refresh it once: `talos-app reboot-test unit >
   ~/.config/systemd/user/talos-reboot-test.service && systemctl --user daemon-reload`. `reboot-test before` says so when the
   installed unit differs from what `unit` prints now (a warning; it still arms).
3. **Restart the machine.** While it is down, send it a TASK from another machine (`peer_send`, label TASK). It queues at the
   sender and goes out when this machine's relay is back (the 24-hour outbox).
4. **After.** Nobody touches the machine. The unit waits up to 10 minutes for what is still coming up, checks, and writes the
   report. By hand: `talos-app reboot-test after [--wait S]` (0 = look once). Exit 0 is a pass.

What it checks, in the report's order:

| Check         | Passes when                                                                                                                          |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `rebooted`    | the kernel's boot id differs from the one recorded (a "restart test" that never restarted is a fail)                                 |
| `linger`      | `loginctl` says lingering is on                                                                                                      |
| `supervisor`  | `talos-supervisor.service` is active in the user manager                                                                             |
| `relay-local` | `talos-relay-local.service` is active in the user manager                                                                            |
| `main`        | the supervisor's Main state reads `main=running`; `starting`/`no_bridge` are waited on; `signin`, `waiting:`, `stopped` fail at once |
| `task`        | a TASK received since the arming has a reply this machine sent that the other relay took (not merely queued)                         |

A failed `rebooted`, `linger`, or `main` at a sign-in screen is not waited on; the rest are, up to `--wait`.

Nothing from before the boot counts: the kernel's boot time (`/proc/stat` `btime`) is the floor. A TASK that came in between the
arming and the shutdown is not the restart's, and a Main state file older than the boot is waited past (a leftover `stopped` is
not final, and a leftover `running` is not a pass) until the supervisor writes a new one.

The report also has `boot_time` and `keepalive_trigger`: `startup` (the Windows task started with Windows, before any sign-in),
`logon` (it started when the account signed in), `unknown` (a holder that did not say) or `none` (nothing holds the distro; only
meaningful on WSL). The Windows machine's first real restart is where the Startup trigger is measured: whether Windows lets a non-administrator
register it with S4U and whether WSL starts under S4U with nobody signed in are both unknown until then (docs/windows/README.md).

## A Linux machine

Run steps 1 to 4 above, then read the report. Lingering and the two units are the ones from `docs/linux/RELAY-LOCAL.md` and
`talos-app supervise unit`; `supervise` and `relay-local install` are the machine's own first steps if a check says a unit is
missing.

## A Windows machine (WSL)

Same steps, inside the Talos distro, plus the Windows half:

1. The distro must be held from logon: Setup's distro already has it; any other distro needs `apps\windows\keepalive-task.ps1`
   (docs/windows/README.md, "Keeping the distro up"). `talos-app doctor` shows the `WSL keep-alive` row ok.
2. A logon task starts when the account signs in, so with `-Trigger Logon` the account must sign in after the restart, by hand or
   by automatic sign-in. With `-Trigger Startup` (S4U, nobody signed in) the distro should be held from Windows' own start; that
   is the thing to measure on this restart, and the report's `keepalive_trigger` says which one held.
3. After the restart and sign-in, the keep-alive starts the distro, systemd starts the user units (lingering), and the one-shot
   unit runs the check. The unit orders itself after `default.target` as well as the supervisor and the relay; without that
   systemd finds an ordering cycle at boot and drops the check (#2092).

## What this does not cover

A real Windows restart was not run when this was written (there is no Windows on the build machine): the task's own command and
the marker are tested, the restart itself is the coordinator's first real run. Nothing here signs Claude Code in: a Main at a
sign-in screen after the restart is reported as a failure, never pressed through.
