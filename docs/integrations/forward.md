# Forwarded email

New connections no longer use a pasted script. To bring mail you pick out by hand or with a filter in, add a **Zapier**,
**Make** or **n8n** integration in **Settings, Integrations** and let that service sign in to Google:

1. Create the integration in the app. It shows a URL and an `Authorization` header.
2. In the service, start with its Gmail trigger for new mail with a label, then add its step that sends a web request
   (the app says which).
3. Send JSON with `title` (the subject), `from` (the sender), `summary` (the text), `url` (a link to the mail) and
   `priority`. Set `priority` to `high` or `normal`; without it the item lands under **Other** without an alert.
4. Add a second header, `Idempotency-Key`, and fill it with the message ID from the trigger. Without it, two mails with
   the same text within 7 days count as one, and the second never shows. A fixed value drops
   every mail after the first for 7 days.

What the service reads passes through it on the way to your relay. Each service has its own plans and limits; check that
yours includes the step that sends a web request. For a work account, ask your IT team first; Gmail on a work account has
[its own setup](gmail_work.md) behind the work switch.

A text up to 4,000 characters reaches the agent in full. To label mail as it arrives, make one Gmail filter: **To**
`you+talos@…` (your address with `+talos` before the @) → **Apply the label** `Talos/Inbound`.

## If you connected Forwarded email with a script

It keeps working, and there is nothing to change: mail with the label `Talos/Inbound` still reaches the agent in full (up to
4,000 characters) as `email.forwarded`, high priority. If it ever stops, set up one of the services above, then run
`uninstall` in the script and disconnect the old connection. A Gmail script picks up the same label; the two use separate
dedup namespaces (`forward:` and `gmail:`), so using both shows labelled mail twice.
