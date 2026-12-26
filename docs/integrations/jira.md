# Jira (work)

Ships **disabled**. **Ask your IT team before connecting these.** Your workplace may have rules about API tokens.

## Polling (no admin needed)

Create an API token with scopes (Jira, `read:jira-work` and `read:jira-user`, 365 days), then paste your site (`yourteam.atlassian.net`), your
Atlassian email and the token. Every 3 minutes the relay asks for what changed on issues assigned to you or watched by you.
The first check only sets the starting point (no backlog). Your own changes and comments are skipped. Only `*.atlassian.net` sites are accepted. Ten failures in a row leave a
note in your main thread. The connection is paused only when Jira refuses the token (401 or 403) or a field is missing;
otherwise the relay keeps trying about once an hour.

Kinds: `jira.assigned` (high), `jira.comment`, `jira.status`.

## Optional: real time with an Automation rule (project admin)

Add a rule with a **Send web request** action: method POST, URL = the connection URL, header
`Authorization: Bearer <connection secret>`, body:

```json
{
  "kind": "assigned",
  "issue": {
    "key": "{{issue.key}}",
    "summary": "{{issue.summary.jsonEncode}}",
    "status": "{{issue.status.name}}"
  },
  "initiator": "{{initiator.displayName.jsonEncode}}",
  "comment": "{{comment.body.jsonEncode}}"
}
```

`jsonEncode` escapes quotes and line breaks so a comment cannot add keys to the body. The relay ignores any URL or `talos` key in the body: links are built from your configured site. Use `"kind": "comment"` or `"status"` in rules with those triggers. **The smart values are an inference from Atlassian's
documentation and have not been run against a real site: test the rule before relying on it.** An admin webhook
(`X-Hub-Signature: sha256=…`, `X-Atlassian-Webhook-Identifier`) is also accepted.
