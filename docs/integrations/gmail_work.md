# Gmail on a work account (work)

Ships **disabled**. **Ask your IT team before connecting these.** A small Google Apps Script inside the work Google account
checks for new mail every 5 minutes and sends a short preview of each new message to your relay. Some workplaces block Apps
Script or outside requests; if Google refuses, stop. Events use the `gmail_work` source and go to the work thread (falling
back to the Inbox).

This is the only connection still set up with a script: Zapier, Make and n8n integrations are not behind the work switch, so
work mail sent through them would not get the work thread or the work retention rule.

## Set up (about 3 minutes)

1. Turn on Gmail (work) and create the connection in the app. It gives you a script with a one-time **claim code** inside.
   If you want your own search or forward label, fill them in before you copy the script: they are part of its text.
2. Open Google Apps Script, **New project**, paste the script.
3. Choose `install` and **Run**. Google asks for permission (read your mail, call an external service): **Allow**.

The script trades the claim code for the signing secret on its first run. The code works once and expires after 30
minutes, so the pasted text never holds a live secret. If the claim fails, make a fresh script in the app.

What it sends, the filters and the quota are exactly as in [gmail.md](gmail.md).

## Update the script

A fix to the script reaches you only when you paste the updated script into your Apps Script project (your connection and
settings are kept).
