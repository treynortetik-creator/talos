# One Talos server per person

For the person who runs Talos for a team of about 20. Everyone gets a small server of their own, and one script looks after
all of them.

> **You can read everyone's messages.** Whoever can open the Railway account, or holds the access key or a person's key file,
> can read everything on that person's server: messages, files and who signed in. The script never shows messages, but it can't
> stop anyone from looking. Tell people this before they start. It is also true for anyone who steals the login: that opens all
> servers at once.

**Not tried yet.** All of this ran only against a stand-in on one computer, never at the real Railway. Steps marked
**[untried]** depend on how Railway really behaves. Try them with invented content first.

## Before you start

1. **A Railway account that belongs to the company**, on the Pro plan, with two-step sign-in and two named people who can open
   it. Don't use somebody's private account.
2. **An access key for one workspace.** Railway: account settings, Tokens, choose the company's workspace, create.
   **[untried]** The script refuses a key that opens more than one workspace.
3. **A computer with Node 24 or newer and this repository**, with `pnpm install` done once.
4. **A private folder for key files**, for example `~/talos-keys`. The script refuses a folder inside a git project and the
   synced folders it recognises: iCloud, Dropbox, OneDrive, Google Drive, and a Mac's Desktop and Documents. It can't know every
   sync or backup program, so choose one that nothing copies.
5. **Decide the web address now.** An address like `p01.talos.example.com` is better than Railway's own, because changing it
   later means pairing every phone again. You need someone who can add entries to the company's web addresses.

In each new terminal window, give the script the access key. This way it stays off the screen and out of the history:

```bash
read -rs RAILWAY_API_TOKEN && export RAILWAY_API_TOKEN
```

Paste the key, press Return, and close the window when you are done. Only one person should run the script at a time. People
are numbers: `p01`, `p02`. Keep the list of who is who somewhere private, not at Railway.

## Add a person

```bash
node scripts/company-servers.ts add --release 0.1.50 --key-file ~/talos-keys/p01.txt --domain talos.example.com
```

Leave out `--domain` to use Railway's own address. Without a number you get the next free one. The script then tells you what is
left to do by hand:

1. With `--domain`: have the entries it prints added, and wait until the address opens. **[untried]**
2. Put the key file in the company password manager, then delete the file. **If you lose the key and Railway no longer has the
   server's settings either, nobody can open that person's data or backups again.** There is no other copy.
3. Send the person the **one link** in the file, never the file itself. It works once and for 7 days.

**Bug reports to you.** Add `--reports-to` and the web address of your own Talos server, for example
`--reports-to talos.example.org`. When the person sends a bug report, it then also goes to your server and your Mac: their words,
the screenshot, versions, recent errors and the cleaned log, which app, thread and screen they were on, the screens they visited before
it, and the last messages only if they ticked them. The form says before sending that it goes to the Talos team, with the
screenshot. Tell people anyway. For it to arrive, add the entry from the key file to `BUG_INBOX_SECRETS` on your server and
deploy it. **If there is already an entry for that number, replace it: two for the same number stop your server.** When you remove
a person, take their entry out too. Without `--reports-to`, reports stay on the person's own server and Mac.

The script switches on **daily backups** and checks that they are on. **[untried]** If it can't, it says so: then open the project
on Railway's website, the server, Backups, and tick Daily. A server keeps messages for 7 days and Railway keeps each daily backup
for 6, so **a message can stay at Railway for up to about 13 days**.
If something goes wrong halfway, the script deletes what it had made. If it can't, it names what is left. **[untried]**
A link that ran out before it was used: `remove p07 --now` and `add` again. There is nothing on that server yet.

## See how they are

```bash
node scripts/company-servers.ts list
```

One line per person: up or down, and the version, never content. A person removed in the last 48 hours is shown too.

## Update

```bash
node scripts/company-servers.ts update 0.1.51 --first p01,p02
```

1. The two trial people go first (without `--first`, the two lowest numbers), then the others, one at a time. Each server is
   away for a short moment. **[untried: how long]**
2. If one doesn't come up healthy, everything stops there. It says who is updated and who wasn't touched.
3. It **never puts an older version back**: the newer one may already have changed the stored data. Look at that server's log in
   Railway, solve the cause, and run the same command again. It skips everyone who is done.

Update the servers first and the Macs after. An older server can refuse things a newer Mac sends.

## Remove a person, and take it back

```bash
node scripts/company-servers.ts remove p07
node scripts/company-servers.ts keep p07
```

`remove` shows what goes and asks you to type the number twice. Then the server is off at once, and Railway deletes it, with its
messages, files and backups, 48 hours later. Until then `keep` takes it back and the server starts again. Afterwards nobody can
bring it back, Railway included. The number stays used for those 48 hours. The person's Mac is not touched. **[untried]**

When somebody has left the company and the data must go now, use `remove p07 --now`. It asks the same two questions, and there is
no way back. Railway's pages don't say when a deleted project's backups are really erased. Ask Railway if you must prove it.

## Rehearse a restore

Do this once before the first real person, and again every few months. **[untried: every step]** Use a spare number and invented
messages only.

1. `add` a spare person, `p90`, with its own key file. Connect a test Mac and a phone.
2. Send a message that says "before the backup".
3. In Railway: the project `talos-server-p90`, the server, Backups, make a backup by hand.
4. Send a message that says "after the backup".
5. In Backups, find that backup by its date and press **Restore**. Railway prepares the change; press **Deploy**.
6. Run `list` until `p90` is up. Open Talos on the phone: it should still be signed in, and show the first message. The second one
   may come back from the Mac or may be on the Mac only.
7. Check that the server's `DATA_KEY` in Railway is the one in the password manager. Write down the date and how long it took.
8. `remove p90 --now`.

A backup can only go back into the project it came from, so it doesn't help after `remove`. The old disk stays in the project after
a restore and costs money until you delete it.

## What it costs

| What              | Price                                                      | Source, read on 2026-12-23                                                  |
| ----------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------- |
| Railway Pro plan  | $20 a month, which includes $20 of use                     | [Railway, plans](https://docs.railway.com/reference/pricing/plans)          |
| Memory, processor | $10 per GB and $20 per processor a month, for what is used | the same page                                                               |
| Disk and backups  | $0.15 per GB a month                                       | the same page; [Railway, backups](https://docs.railway.com/volumes/backups) |
| One Talos server  | about $1.50 to $3.25 a month                               | [our own estimate](deploy-railway.md), not measured for a team              |
| **20 people**     | **about $30 to $65 a month in all**                        | worked out from the lines above                                             |

Look at Railway's usage page after the first week and set a spending limit there. **[untried]**
