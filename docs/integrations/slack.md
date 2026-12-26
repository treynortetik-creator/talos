# Slack (work)

Ships **disabled**. **Ask your IT team before connecting these.** A workplace admin controls which apps can be added to a
workspace; if Slack says "Request to install", an admin has to approve it.

## What it reads

Direct messages, group direct messages, and channel messages that mention you. Everything else is dropped by a
pre-filter right after the signature check, before anything is stored. Your own messages, edits, deletions and joins are
dropped too. The app asks for four user scopes and nothing else: `im:history`, `mpim:history`, `channels:history`,
`groups:history` (a channel message only matters when it mentions you, and Slack only delivers channel events with the
history scope). Names are not looked up, so events show Slack ids.

## An agent's bot

A Slack connection listens either to your own account (the default) or to an agent's bot user (`identity: bot`, chosen
when the connection is made and not changed after). A bot connection keeps what is addressed to the bot: direct
messages to it, group direct messages it is in, and channel messages that mention it (`slack.bot_dm`,
`slack.bot_mpim`, `slack.bot_mention`). The same three switches turn these on and off.

In the wizard, pick **An agent's bot** under **Whose messages?**. The choice is fixed once the Signing Secret is saved; the other
kind is a second Slack connection, and both can run side by side. A bot has two ways to the same connection:

- **Add to a bot app you already have** (the agent already posts through it): in that app's settings turn on **Event
  Subscriptions** and paste the Request URL, subscribe to the bot events `message.im`, `message.mpim` and
  `message.channels`, check the bot scopes `im:history`, `mpim:history`, `channels:history` and `chat:write` (reinstall if Slack asks),
  and switch on the **Messages Tab** under App Home. An app has one Request URL for all its events: if it already sends
  its events somewhere else, this replaces that, so check first.
- **Create a new bot app**: a manifest link with the bot events above, the bot scopes `im:history`, `mpim:history`,
  `channels:history` and `chat:write`, a bot user, and the App Home Messages tab on with messages allowed. `chat:write`
  is there because Slack requires it for the Messages tab (without it nobody can DM the bot); the
  relay keeps only the Signing Secret. No user scopes, no private channels.

Either way, paste the app's Signing Secret. The bot only hears public channels it has been added to.

To let your agent answer as the bot, save the bot token on the computer it runs on: Settings, This Mac, Setup on a Mac, or
`talos-app slack bot-token <connection id>`. It stays in that computer's key store. The agent can only answer people who
wrote to the bot, in that same DM or thread, and you approve each reply on a card unless you turn on **Let my agent reply
in Slack without asking** on the connection page.

What the bot itself posts is dropped, so the agent never hears its own replies.

If messages are missing, **Recent deliveries** says why:

- `held_bot_unknown`: for the first day after a bot connection is made, until it has heard from its bot once, your own
  connection holds every bot's messages back (at most 50, for 24 hours). They are replayed once the bot is known.
- `other_bot`: the event is for another bot or app than the one this connection learned from its first event.
- `not_bot`: Slack delivered the event for a person. Give an agent's Slack app bot scopes only, no user scopes.
- `old_secret_unlearned`: after you pasted the secret of another app, an event of the old app came in. It stops with the new
  app's first event.

## Set up

1. Tap **Open Slack**. The app manifest link has the request URL and scopes filled in. Pick the workspace and **Create**.
2. In Slack open **App Manifest** and tap **Verify** next to the Request URL. The relay answers Slack's
   `url_verification` before any secret exists, so it goes green. Then **Install to Workspace**, **Allow**.
3. Paste the **Signing Secret** (Basic Information). That is the only thing asked for: no user token is collected, and your Slack id comes from the signed event itself.

## Verification

`X-Slack-Signature: v0=` + hex HMAC-SHA256(signing secret, `v0:{X-Slack-Request-Timestamp}:{raw body}`), compared in
constant time, rejected when more than 5 minutes old. A retry or replay carries the same `event_id`, so it is stored once.

The `url_verification` reply is `text/plain`, only for a short challenge made of letters, digits and `._~-`.
