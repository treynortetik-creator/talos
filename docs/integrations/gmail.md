# Gmail

New connections no longer use a pasted script. To bring new mail in, add a **Zapier**, **Make** or **n8n** integration in
**Settings, Integrations** and let that service sign in to Google:

1. Create the integration in the app. It shows a URL and an `Authorization` header.
2. In the service, start with its Gmail trigger for new mail (a search such as `in:inbox category:primary` narrows it),
   then add its step that sends a web request (the app says which).
3. Send JSON with `title` (the subject), `from` (the sender), `summary` (the text), `url` (a link to the mail) and
   `priority`. Set `priority` to `high` or `normal`; without it the item lands under **Other** without an alert.
4. Add a second header, `Idempotency-Key`, and fill it with the message ID from the trigger. Without it, two mails with
   the same text within 7 days count as one, and the second never shows. A fixed value drops every
   mail after the first for 7 days.

What the service reads passes through it on the way to your relay. Each service has its own plans and limits; check that
yours includes the step that sends a web request. For a work account, ask your IT team first; Gmail on a work account has
[its own setup](gmail_work.md) behind the work switch.

To send only mail you pick out, start with the service's trigger for new mail with a label instead. To label mail as it
arrives, make one Gmail filter: **To** `you+talos@…` (your address with `+talos` before the @) → **Apply the label**
`Talos/Inbound`. A text up to 4,000 characters reaches the agent in full.

## If you connected Gmail or Forwarded email with a script

It keeps working: the Google Apps Script in your Google account still sends new mail every 5 minutes, and you can still
change its filters and thread on the connection page. There is nothing to change. If it ever stops, set up one of the
services above, then run `uninstall` in the script and disconnect the old connection. Do not keep both, or each mail
shows twice. If you have both scripts, mail with the label shows twice.

## What it sends

Every 5 minutes: new messages matching the search (default `in:inbox category:primary`), with a 300 character preview.
Your own replies in those conversations are not sent, unless your search asks for sent mail (`from:me`, `from:` with your
full address, `in:sent` or `in:anywhere`). Other searches, such as `to:sam@example.com`, do not count as asking. Mail you
send to yourself is sent.
Messages carrying the forward label (default `Talos/Inbound`) arrive with up to 4,000 characters and become
high priority items. After a long outage the script catches up over its next runs; mail that waited longer than 7 days is let
go, and the Inbox shows "Some mail was skipped" once, with the dates.

## Filters

| Toggle        | Default | Meaning                                                                                  |
| ------------- | ------- | ---------------------------------------------------------------------------------------- |
| Primary inbox | on      | Mail that is not forwarded and not from a VIP. Off keeps only VIP and forwarded mail.    |
| VIPs          | on      | Addresses in the connection's VIP list are high priority and survive the Primary toggle. |
| Forwarded     | on      | Mail with the forward label.                                                             |

Mail in a Promotions, Social, Updates or Forums label is low priority.
