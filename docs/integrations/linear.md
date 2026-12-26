# Linear

Paste a personal API key; the app calls `webhookCreate` once (GraphQL, header `Authorization: <key>`, no `Bearer`) and keeps
only the webhook secret. Verification: `Linear-Signature` = hex HMAC-SHA256(secret, raw body); the body's
`webhookTimestamp` must be within 60 seconds; dedup on `Linear-Delivery`. Issues assigned to you are high priority; other
issue changes are low and off by default.

Who "you" is: the `user_id` you typed, or else the account the API key belongs to, which the relay asks Linear for before it
forgets the key. If Linear does not answer, no issue counts as yours until you type a `user_id`.
