# Talos on Windows (WSL 2)

Talos runs on Windows inside WSL 2, in an Ubuntu distro, exactly as it runs on Linux: the bridge, tmux, Claude Code and the
Linux supervisor all live there. tmux stays in the install but is optional: only CLI Main, CLI threads and the agent's screen need it, and an SDK Main runs without it. Windows only starts the distro at login and keeps it running. There is no native Windows
build; the tests do not run on native Windows either.

The file here is a draft. Nothing in Talos installs it, and it changes the owner's machine, so it is applied only with the
owner's OK. The keep-alive task is in `apps/windows`, beside the installer (see "Keeping the distro up" below).

| File                                     | What it does                                            | Where it goes                                     |
| ---------------------------------------- | ------------------------------------------------------- | ------------------------------------------------- |
| [`wslconfig.example`](wslconfig.example) | caps WSL's memory and cores, so a game keeps its memory | `%UserProfile%\.wslconfig`, then `wsl --shutdown` |

When Talos Setup fails on the WSL step on someone's PC, [IF-WSL-FAILS.md](IF-WSL-FAILS.md) goes through each red line Setup
shows, what it means, and the fix, for whoever helps them on a call.

**Windows is parked** (2026-11-18): [PARKED.md](PARKED.md) says where it stands and what to do first to resume.

For the day someone installs Talos on a Windows PC, [INSTALL-DAY.md](INSTALL-DAY.md) lists every Setup page in order, with what
to click, what each step looks like when it has gone wrong, and which files to send.

## Setting up the distro

1. Install Ubuntu and use it by name: `wsl -d Ubuntu`. Do not change the default distro to reach it; on a machine with Docker
   Desktop the default may be `docker-desktop`, which has no bash.
2. Turn on systemd: `/etc/wsl.conf` holds `[boot]` `systemd=true` (Ubuntu's default). Then `wsl --shutdown` in Windows.
3. Turn on lingering, so the supervisor keeps running when no WSL window is open: `loginctl enable-linger "$USER"`.
4. Clone and install inside the Linux home (`~/Talos/talos-app`), never under `/mnt/c`: on a Windows drive file modes are not
   enforced, so Talos refuses to keep its secrets or config there, and every file call is slow.
5. Run `talos-app doctor`. On WSL it adds rows for the distro, systemd, lingering, and where the Talos folders live.

## Keeping the distro up

WSL stops a distro once no Windows process holds it, and the systemd user services inside it stop too: the supervisor and the
machine's own relay (`docs/linux/RELAY-LOCAL.md`). A machine that must answer a TASK with nobody at it needs something on
Windows that holds the distro from logon on.

- **The Talos distro that Setup made** is already held: `install.ps1` registers `keepalive.ps1` as a logon task.
- **A distro you set up yourself** (an Ubuntu where Talos was installed by hand, such as a CI distro): run once, as that Windows
  user, no administrator:
  `powershell -ExecutionPolicy Bypass -File apps\windows\keepalive-task.ps1 -Distro <name>` (`-WhatIf` shows it first,
  `-Remove` takes it away). It registers the task `Talos keep-alive (<name>)`, which at logon runs hidden
  `wsl.exe -d <name> --exec /bin/sh -c "...; exec sleep infinity"`, and starts again a minute after WSL ends the hold. Start it
  now with `Start-ScheduledTask -TaskName "Talos keep-alive (<name>)"`.
- **After an unattended Windows restart** (an update, a power cut) nothing signs in, so a logon task holds nothing until someone
  does. `-Trigger Startup` registers the task to start with Windows instead, as the same user with S4U (your own account, no
  password stored, no network credentials), still at the lowest run level; `-Trigger Logon` stays the default and the fallback.
  **Two things are not known from here and must be measured on the PC, once:** that Windows lets a non-administrator register a
  startup task for S4U, and that `wsl.exe` starts the distro under S4U with nobody signed in. Run it with `-Trigger Startup`,
  restart with nobody signing in, then sign in and run `talos-app doctor`, or read the restart test's report: if
  the row says `started at startup` (the report: `keepalive_trigger: startup`), it works, provided the distro was already up before you signed in (the distro's uptime shows it). If registering fails, or the distro is not up after the restart, use `-Trigger
  Logon` and let the account sign in by itself. The report names the trigger that held the distro (`keepalive_trigger`).
- **Check from inside:** `talos-app doctor` has a `WSL keep-alive` row. It is `ok` while the holder's marker
  (`/dev/shm/talos-keepalive-<uid>.pid`, written by the task, or by the Talos distro's own hold) names a live `sleep infinity`
  or `talos-wsl.sh hold`, and a warning, with the command above, when nothing holds the distro. The marker counts only when its
  file and the process it names belong to the same user (root or this one) and the process's parent is WSL's own `/init`. That
  last rule is what WSL 2 is believed to do for a process started by `wsl.exe --exec`; it was not measured on a real WSL here, so
  if the row warns on a machine whose task is plainly running, look at `ps -o pid,ppid,args` for the holder and its parent first.

**Why a held process, and not `vmIdleTimeout=-1` in `.wslconfig`.** The measured fact in this repo (WINDOWS-PLAN.md, option 1)
is that an idle distro stops within minutes and a held process cures it; the logon task is that cure, per distro, and it is
undone by deleting one task. `vmIdleTimeout` is a different knob: it times the whole utility VM out after every distro has
stopped, it is global to every distro on the PC, and it keeps the VM's memory held for good. It was not measured here to keep a
distro's systemd services alive, so it is not part of the fix. If a later measurement shows the held process is not enough on
some PC, the setting goes into `wslconfig.example` as a second step, with that measurement beside it.

## What is different on WSL

- **Process start times.** WSL's `ps` prints a start time that can jump by seconds for one running process. Talos reads it
  from `/proc` instead (`apps/bridge/src/proc-identity.ts`), so a running process is never taken for a new one.
- **Secrets.** There is no desktop keyring in a headless distro, so app sign-ins are kept in files only the owner can read,
  in the Talos settings folder on the Linux disk.
- **Notifications** reach the owner through the phone and the web app. A Windows toast through `powershell.exe` may come later.
- **Keeping the machine awake** is a Windows matter: nothing inside WSL can stop Windows from sleeping.
- **Restart test.** After a Windows restart the distro comes back only when the keep-alive task runs at logon, so the test of
  `docs/linux/REBOOT-TEST.md` is run with the owner's Windows account signed in (or set to sign in by itself).
- **Temp files.** If `/tmp` is small, point `TMPDIR` at a folder on the Linux disk for test runs.
