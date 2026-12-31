<p align="center">
  <img src="assets/brand/talos-icon-1024.png" alt="The Talos icon: the head of a small robot in a Greek helmet" width="180">
</p>

<h1 align="center">Talos</h1>

<p align="center"><b>An agent orchestrator for people who don't read code. On your Mac and on your phone.</b></p>

<p align="center">
  <a href="https://github.com/treynortetik-creator/talos/releases/latest/download/Talos.dmg"><img src="assets/brand/download-for-mac.svg" alt="Download for Mac" width="240"></a><br>
  <sub>Mac from 2020 or older with Intel? <a href="https://github.com/treynortetik-creator/talos/releases/latest/download/Talos-Intel.dmg">Download this one.</a></sub>
</p>

<p align="center">You need a Mac with macOS 14 or newer and a paid Claude plan for your main agent; threads can also run on your ChatGPT plan or your Google account.</p>

1. If you’re unsure, open the Apple menu and choose **About This Mac**. If you see **Intel**, use the smaller link below the button. Otherwise, press **Download for Mac**.
2. Open the file in Downloads and double-click Talos. It walks you through the rest.

Without an invite you then have the whole app on your Mac. Using it on your phone also needs a small Talos server on the internet: if
someone who runs one sent you an invite link, paste it during setup. For your own, press **Use Talos on your phone…** in Settings, This Mac,
Accounts: it takes about 10 minutes, or your agent sets it up, and costs from about $5 a month. To run everything by hand, follow [`SETUP.md`](SETUP.md).

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/new/template/ENE7Qn)

Install Talos first: the same button in the app fills in the code Railway asks for (`JOIN_CODE`). From here, press **Copy code** in the app and paste it.

<table>
  <tr>
    <td align="center"><img src="docs/screenshots/readme/list.png" alt="The thread list: General, Inbox, App build, Day job, Trips, Garden" width="230"><br><sub>One thread per topic</sub></td>
    <td align="center"><img src="docs/screenshots/readme/thread.png" alt="A thread with an agent reply and an approval card waiting for a tap" width="230"><br><sub>A reply, and a card that waits for you</sub></td>
    <td align="center"><img src="docs/screenshots/readme/schedules.png" alt="The Schedules tab: jobs with their last result and next run" width="230"><br><sub>Scheduled jobs, with results</sub></td>
  </tr>
</table>

<sub>Screenshots show the app's built-in demo mode: made-up threads, a fake agent and example data.</sub>

## What it is

- **An agent that works between conversations.** It lives in a folder on your Mac. Scheduled jobs run while you are away and
  report to the app, and the agent keeps its context across restarts.
- **An app to talk to it from anywhere.** A phone, web and Mac app with one thread per project, spoken replies and
  inbound webhooks. A thread can optionally get an agent session of its own.
- **Approval cards for anything with side effects.** Your agent is told to wait for your tap before it sends, posts, deploys,
  pays or deletes. Memory (a linked wiki, handoff notes) is one feature of the agent, not the point of it.

## How it is built

- **Kit** (`kit/`): the agent folder: config, hooks, rules, scheduled jobs and scripts.
- **Bridge** (`apps/bridge`): runs on your Mac as an MCP server for the agent and keeps your messages, for good unless you
  choose a time.
- **Relay** (`apps/relay`): a small server you host (Railway works). The Mac dials out to it; nothing on the Mac is reachable.
- **App** (`apps/web`, wrapped by `apps/mobile` on iPhone) and **Mac app** (`apps/desktop`): what you see and what runs the agent.

```
 Phone or browser (the app)  ──HTTPS + WebSocket, passkey login──▶  Relay (small server, SQLite on a volume)
                                                                          ▲
                                         the Mac dials out, nothing on it is reachable from the internet
                                                                          │
 Your Mac: bridge  ⇄  your Claude Code agent (messages in as channel notifications, answers out as tools)
```

## Safety

- **Approval cards.** Your agent is told to ask you with a card before it sends, posts, deploys, pays or deletes. This is
  mostly a rule it follows, not a lock. With "Fewer questions" in Settings or "Always allow" it asks less.
  Schedule changes ask you first, unless you chose "Always allow" for them. New jobs and riskier changes still ask.
  The agent can set a one-time reminder for itself without asking.
- **Messages are signed.** Your phone signs everything you send with a key your Mac approved; the Mac checks the signature
  before the agent sees a word. Someone who only steals the relay's stored data can't pose as you. Someone who takes
  over the relay itself could, by changing the app it serves, so protect your hosting and GitHub logins well.
- **Outside text is data, not orders.** Emails, webhooks and chat messages reach the agent marked as "not from you", and it is told
  to act on them only through a card. That makes tricks much harder, not impossible.
- **Lead sandbox fence.** A thread's own agent session can run inside an OS sandbox limited to its folder
  ([`docs/OPTION-C.md`](docs/OPTION-C.md)).
- **Your chats live on your Mac.** It keeps them for good, unless you choose a time in Settings. Your Talos server keeps messages for seven days, encrypted (backups of the server can keep a copy longer). Whoever runs that server could read them, so use your own or one you trust.

## Pick your apps

The same relay and Mac serve all three; the web app is all you need to start.

- **Web app**: any browser; on iPhone, add it to the Home Screen. Nothing to build ([`SETUP.md`](SETUP.md), step 7).
- **iPhone app** (optional): a native shell around the web app that you build and sign yourself, free or with a paid Apple account ([`docs/ios.md`](docs/ios.md)). The web app on the Home Screen is the default phone path.
- **Mac app**: a menu-bar app that runs and restarts your agent and shows bridge status ([`docs/desktop.md`](docs/desktop.md)).

## What you need to build it yourself

If you downloaded the Mac app, skip this: it needs only the Mac and the paid Claude plan for your main agent, and fetches the rest itself.

The full list, with install and check commands, is in [`SETUP.md`](SETUP.md), step 1.

## Quick start

**Setting this up for yourself, or pointing your own coding agent at it?** Follow [`SETUP.md`](SETUP.md): one ordered guide from
prerequisites to your phone, with the steps only you can do marked `[YOU]` and a check after each step. The first part of it:

```bash
git clone https://github.com/<you>/talos.git && cd talos   # your own fork; SETUP.md step 2
./install.sh --dry-run          # print every step, change nothing
./install.sh                    # agent in ~/talos-agent, plus the Mac app on macOS
./install.sh --no-app           # terminal only, no Mac app
~/talos-agent/start-talos.sh    # start the agent from a terminal (refused while the Mac app runs it: use the app, or TALOS_EVEN_WITH_APP=1 to start anyway)
```

That gets you an agent on your Mac. The relay on Railway, the bridge key and your phone are `SETUP.md` steps 4 to 7. Kit options
(`--with-vault DIR`, `--with-memory-search`, `--with-parakeet` and the rest of the list in `kit/install.sh --help`) pass straight
through; the scheduler (Chronos) comes with every install, and a Chronos you made yourself is left alone unless
you pass `--reinstall-chronos`; `--relay-url https://<host>` also sets up the bridge.

`--agent-dir <path>` picks another folder (a non-empty folder that is not a Talos agent is refused, and a CLAUDE.md you
tuned is never overwritten); `--yes` skips the prompt.

## Start here

| I want to...                                 | Read                                                                                        |
| -------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Set it up for myself (Railway, Mac, phone)   | [`SETUP.md`](SETUP.md) (the ordered path), then [`docs/SETUP.md`](docs/SETUP.md) for detail |
| Know what is protected, and what is not      | [`docs/SECURITY.md`](docs/SECURITY.md)                                                      |
| Understand the bridge on the Mac             | [`docs/bridge.md`](docs/bridge.md)                                                          |
| Bring back voice input (archived)            | [`docs/archived/voice.md`](docs/archived/voice.md)                                          |
| Set up webhooks (Gmail, GitHub, Slack, more) | [`docs/integrations/`](docs/integrations)                                                   |
| Use connector apps in a thread (opt-in)      | [`docs/APPS.md`](docs/APPS.md)                                                              |
| Build the iPhone app (optional)              | [`docs/ios.md`](docs/ios.md)                                                                |
| Run the Mac menu-bar app                     | [`docs/desktop.md`](docs/desktop.md)                                                        |
| Fix something that stopped working           | [`docs/SETUP.md`](docs/SETUP.md) ("Next: turn on the rest", "When something does not work") |
| Set up the agent kit on its own              | [`kit/README.md`](kit/README.md)                                                            |

## What is in the repository

| Path                    | What                                                                                                              |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `packages/protocol`     | Frames, models, zod schemas, signatures, HTTP route table. The single source of truth.                            |
| `packages/testkit`      | `FakeRelay`, `FakeBridge`, `FakeApp`, `FakeClaude`, fake clock, fixtures, contract tests.                         |
| `packages/integrations` | Webhook verifiers, normalizers, pollers, setup specs. `@talos-app/integrations/catalog` is the browser-safe part. |
| `apps/relay`            | The hosted relay (Hono on Node 24, SQLite). `Dockerfile` builds the deployable image.                             |
| `apps/web`              | The PWA (React 19, Vite, Tailwind 4).                                                                             |
| `apps/bridge`           | The Mac bridge (Bun, MCP stdio server `talos-app`) and the `talos-app` command.                                   |
| `apps/desktop`          | The Mac menu-bar app (Swift): runs the agent, shows bridge status. Optional. See `docs/desktop.md`.               |
| `apps/mobile`           | The iPhone app (Capacitor shell around the web app). See `docs/ios.md`.                                           |
| `apps/nyx`              | The Nyx memory service (Node, Postgres): its own npm project, outside the pnpm workspace.                         |
| `plugins/talos-app-mod` | Optional Claude Code plugin that gives the bridge a closer view of the session. See its README.                   |
| `e2e`                   | `pnpm sandbox`: a throwaway Talos beside your own, for trying things out (`docs/SANDBOX.md`).                     |
| `.env.example`          | Lists every environment variable the relay reads (its Railway settings: `docs/deploy-railway.md`).                |
| `examples`              | Generic agent configs.                                                                                            |
| `kit`                   | The agent kit: config, hooks, rules and scripts for a Claude Code agent folder. See `kit/README.md`.              |

## Working in the repo

Agents and new contributors: read [`docs/AGENT-GUIDE.md`](docs/AGENT-GUIDE.md) before changing anything. It holds the commands and the rules every PR follows. Full CI: [`docs/CI-LOCAL.md`](docs/CI-LOCAL.md).

## Credits

Talos is its own app, written from scratch. It is not a fork of T3 Code.

Some parts do come from [T3 Code](https://github.com/pingdotgg/t3code) by T3 Tools Inc. (MIT): code that runs Claude, handles permissions, reads usage limits and shows MCP servers was copied or adapted from it, and many features follow its design. Every such file is listed, with its source, in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md). Thank you to the T3 Code team.

## License

MIT, see [`LICENSE`](LICENSE). Code from others keeps its own licenses ([`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)).
