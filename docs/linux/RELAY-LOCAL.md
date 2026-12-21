# This machine's own relay (Linux and WSL)

`talos-app relay-local` runs the relay as a systemd user service on this machine and publishes it to your own tailnet with
`tailscale serve`, so your other machines and phone reach it at `https://<machine>.<tailnet>.ts.net`. The relay listens on
127.0.0.1 only; Tailscale is the one way in. (On a Mac the same command runs it as a launchd agent: see "Fleet relay on a Mac" in [`../LINKED-AGENTS.md`](../LINKED-AGENTS.md).)

## One-time steps (yours)

1. `sudo tailscale up`, and sign in. On WSL, Tailscale runs inside the distro, not on Windows, and the distro needs systemd:
   put `[boot]` and `systemd=true` in `/etc/wsl.conf`, then `wsl --shutdown` from Windows.
2. Turn on HTTPS certificates for the tailnet at https://login.tailscale.com/admin/dns.
3. `sudo tailscale set --operator=$USER`, so this user may publish with `tailscale serve`.
4. `sudo loginctl enable-linger $USER`, so the service runs without a login.

## Install

```
talos-app relay-local install
```

It checks first (nothing is written if Tailscale refuses, if the built relay or web app is missing, or if another app already
holds the root of the HTTPS port), writes the unit and `relay-local/relay.env` (mode 600, under the Talos home), restarts the
service, waits up to 15 seconds for its `/healthz` to answer, then runs `tailscale serve` and checks it is really published.
A rerun always restarts the service, so it is the step after an update. Data lives in `relay-local/data` under the Talos home.
The `DATA_KEY` and VAPID keys are made once and never replaced; run `install` again any time (for example after an update).
Back up `relay.env`: without `DATA_KEY` the relay's stored data cannot be read, and install refuses to make a new key while
`relay-local/data/relay.sqlite` exists. Do not put `PORT`, `PUBLIC_ORIGIN`, `RP_ID`, `RELAY_BIND_HOST` and the like in it: the
unit decides them, and install refuses such a file.

Also: `talos-app relay-local unit [--name <machine>.<tailnet>.ts.net]` prints the service file; `talos-app relay-local status` shows the service, `/healthz`,
whether serve publishes the port and the name. `--port N` changes the loopback port (default 8787).

The relay needs `apps/relay` and `apps/web` built (`pnpm --filter @talos-app/relay build`, `pnpm --filter @talos-app/web build`).
To stop publishing, run `talos-app relay-local off` (it removes only the relay's handler and leaves another app's alone).

To have your other machines use this machine's relay: run `talos-app peer create <name>` here, then on each OTHER machine run `talos-app peer add <name> --url <the new inbox url>` with the new secret (`peer add` sets where that machine sends). A fleet link keeps its mark only if you move it yourself and confirm in the terminal; see "Fleet messages" in [`../LINKED-AGENTS.md`](../LINKED-AGENTS.md).
