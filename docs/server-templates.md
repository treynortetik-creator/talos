# One-click templates for a Talos server

For a person who runs their own server and does not write code. Railway first, Render next. Checked against both hosts'
documentation on 2026-12-27. A server was made from the Railway template on 2026-12-30, through Railway's API; Render's has not been deployed yet.

## This Mac with Tailscale

Choose **Use Talos on your phone** and then **This Mac**. Keep the Mac on and awake.
As of December 27, 2026, the [Personal plan](https://tailscale.com/pricing?plan=personal) is free for personal use by up to six people, with unlimited personal devices.

1. Get Tailscale from the [Mac App Store](https://apps.apple.com/us/app/tailscale/id1475387142) or [tailscale.com](https://tailscale.com/download/mac). Open it, sign in and turn it on.
   If Talos asks, open [DNS in the admin console](https://login.tailscale.com/admin/dns). Turn on MagicDNS, then choose **Enable HTTPS** under **HTTPS Certificates**.
   Do this once. The certificate puts the Mac’s [network name in a public list](https://tailscale.com/docs/how-to/set-up-https-certificates). Press **Check again** in Talos.
2. Get Tailscale on your phone. Use the same account and turn it on.
3. On the Mac, press **Turn on access**. Everyone on your Tailscale network can reach the sign-in page. Each new device needs your approval.
4. Scan the code with your phone’s camera. The first visit can take a minute. Check the four words on both screens. For [iPhone alerts](https://webkit.org/blog/13878/), add Talos to your Home Screen and allow notifications there.

Return to **This Mac** to **Turn off access** or get a new code after a name change. To move to Railway, go back and choose **Railway**.
The move turns off access through this Mac. Scan a new code and set up alerts again.

The app uses [Serve](https://tailscale.com/docs/reference/tailscale-cli/serve) on HTTPS port 8444, outside the [ports Funnel allows](https://tailscale.com/docs/reference/tailscale-cli/funnel).
It leaves other sites alone. The server starts a temporary connection on this Mac each time it runs, only for the approved name.
A real phone still needs to confirm setup and alert delivery.

## What a person does at a paid host

1. In Talos on the Mac: choose the host and press **Copy code**.
2. Press the host's button, sign in, choose the paid plan, press **Deploy**. Render asks for the code (`JOIN_CODE`); at Railway it is filled in.
3. Copy the server's address from the host and paste it into Talos. Done.

The page for steps 1 and 3 is "Use Talos on your phone" in the Mac app. At Railway there is no step 1: the button opens
`PhoneHost.railwayTemplate` (`PhoneServerCopy.swift`) with `?JOIN_CODE=<the code>`, and Railway's form fills it in. Without a code the server makes its own invite and writes one line, `Your Talos server
is ready. Copy this link into Talos ...`, in the host's log; the page takes that link too.

## The agent does it (Railway)

The button "Let your agent do it" on that page runs `talos-app own-server railway --agreed`; in a terminal, `talos-app own-server railway`
asks first, because it costs about $5 a month. An agent session is refused it, so the press is always the person's.

1. It installs Railway's own tool with Railway's own installer (`https://railway.com/install.sh`, no Homebrew, no Apple tools) into
   `<Talos home>/own-server/railway`, which is closed to agents and is the tool's whole home: a Railway sign-in the person already has is not touched.
2. The person signs in, and picks the Hobby plan, in the browser. It waits 5 minutes for the first and 15 for the second.
3. It makes the project and the service `talos`, the disk at `/data` and the address, then sets image, `PORT`, `JOIN_CODE`, health check
   and automatic updates in one go, so the server starts once. The code goes to the tool on standard input.
4. It waits up to 10 minutes for `/healthz`, signs out, removes the tool, and prints the address. The page then connects as in step 3 above.

`made.json` there keeps which project and service it made: a run that was cut short goes on with them, and never makes a second one. With more than
one paid workspace it stops, since it doesn't choose who pays; in a terminal `--workspace <name>` names it.

**Automatic updates:** Railway's tool takes `source.autoUpdates` (`type`, `schedule`) with `railway environment edit`. The command reads the
setting back and says so when it isn't there. **Not proven without an account:** that Railway then follows `:stable`.

## Who can be first

The address is public from the first minute, so being first must prove nothing. Only a code gets a Mac in, and it works once.

- **The normal way: the Mac makes the code.** The person's Mac makes it before the server exists, and it goes into the template as the
  only variable. From its first second the server takes nobody without it. Nothing has to be found in a log. At
  Railway the code is in the address the button opens, so the browser's history has it; it works once, and only together with the server's address.
- **Without a code** the server makes one, keeps it in `server-keys.json` on its disk and writes the link in its log at each start
  until a Mac has joined. Both can be read only with the owner's login at the host.
- A code from the Mac lives 30 days from the first start; after that the Mac makes a new one, pasted into `JOIN_CODE`. The link in the
  log lives one day, since logs are kept and passed on; after that, a restart of the server makes a new link. A server whose keys were set by hand keeps the old rule: seven days, and `JOIN_CODE_EXPIRES_AT` is required.

**The page in the app** gets the code from `talos-app own-server code`, which keeps it until a join worked ("New code" makes another), and runs `talos-app join --own` with
the pasted address. If the pasted text already holds a code (the link from the log), that one is used.

## What the server makes itself

At the first start, for whatever is not set: `DATA_KEY`, the push keys, `PUBLIC_ORIGIN` (from `RAILWAY_PUBLIC_DOMAIN` or
`RENDER_EXTERNAL_URL`), `RP_ID`, `VAPID_SUBJECT` (its own address). A value set by hand wins. The keys are in `/data/server-keys.json`, mode 0600.

- **The key lies beside the data it opens.** Whoever has the whole disk or a backup of it can read it; so a backup can also be put back
  with nothing else. Whoever wants the two apart sets `DATA_KEY` by hand before the first start.
- **The address stays.** Once a Mac has joined, the server keeps the address it joined at, also when a second domain is added at the host.
  To move on purpose, set `PUBLIC_ORIGIN` and `RP_ID` (every device is then set up again).
- **It refuses to start**, with one sentence in the log, when it has no lasting disk, when its disk is empty although this container had data on
  it, when it has data but no key, and on Railway when it has no address. A **new, empty disk in a new container** looks like a
  first start; nothing on the server can tell the two apart.

The server keeps its two latest backups on the same disk. If it skips a backup before an update, the log says why.

## Railway: what to fill in

The template is `https://railway.com/new/template/ENE7Qn`, reachable by its link only (not in Railway's marketplace). It was made from a project with
`railway templates create --project <id>`, which copies the names of variables but not their values. One service:

| Field                                  | Value                                                               |
| -------------------------------------- | ------------------------------------------------------------------- |
| Source, Docker image                   | `ghcr.io/treynortetik-creator/talos-relay:stable`                   |
| Service name                           | `talos`                                                             |
| Variable `JOIN_CODE`                   | no value; description: "The code Talos shows on your Mac". Required |
| Settings, Public Networking            | HTTP, port `8080`                                                   |
| Settings, Healthcheck Path             | `/healthz`                                                          |
| Settings, Start command                | empty (the image has its own)                                       |
| Settings, Serverless                   | off                                                                 |
| Right-click the service, Attach Volume | mount path `/data`                                                  |

Set no `DATA_KEY`, also not with `${{secret(...)}}`: a random text of that shape is mostly not a valid key, and the server makes a good one.

**Updates:** Railway can follow `:stable` by itself: service, Settings, Source, **Configure Auto Updates**. `railway templates create` leaves that
switch out, so a server from the template does not update itself until the person turns it on there. A template whose own settings have
`source.autoUpdates` passes it on (tried 2026-12-30 with `templateDeployV2`). Each update is a short
break. `talos-app relay connect` ([`deploy-railway.md`](deploy-railway.md)) updates it from the Mac as well.

## Render: `render.yaml`

The file at the root of the repository is the template; the button is `https://render.com/deploy?repo=<the public repository>`. The
plan in it is the smallest paid one, because the free plan has no disk. Render stops the old server before it starts the new one when there is a disk.

**Updates: Render does not do them by itself.** Its documentation says that a service made from an image is not deployed again when the tag moves. The
person presses **Manual Deploy, Deploy latest reference** for each new version. A deploy hook (a secret address that does the same)
could be called by the Mac later; that is not built.

## Whose address the limits count

| Host    | Header             | Known from                                                                                                                              |
| ------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| Railway | `X-Real-IP`        | their documentation                                                                                                                     |
| Render  | `CF-Connecting-IP` | tried from outside: Render's edge (Cloudflare) answers 403 to a request that brings its own; one that brings `X-Real-IP` is let through |

On Render the server therefore never reads `X-Real-IP` (`CLIENT_IP_HEADER`, set by itself when `RENDER=true`). **Not proven without an account:** that Render
hands `CF-Connecting-IP` on to the server. If it does not, the last entry of `X-Forwarded-For` counts, which a visitor cannot choose either, but
strangers may then share one limit. `TRUST_PROXY_HOPS` stays 1 on both.
