# Linear

Paste a personal API key; the app calls `webhookCreate` once (GraphQL, header `Authorization: <key>`, no `Bearer`) and keeps
only the webhook secret. Verification: `Linear-Signature` = hex HMAC-SHA256(secret, raw body); the body's
`webhookTimestamp` must be within 60 seconds; dedup on `Linear-Delivery`. Issues assigned to you are high priority; other
issue changes are low and off by default.

Who "you" is: the `user_id` you typed, or else the account the API key belongs to. The relay asks Linear for that
(`viewer { id }`) each time a key is pasted, before it forgets the key, and stores the id as `key_user_id`. If Linear does not
answer, setup still finishes, but without a typed `user_id` no issue counts as yours. A connection made before the relay asked
has no such id: set Linear up again. The wizard sends a blank `user_id` box as `''`, which removes an id
typed earlier; a save without the field keeps it.
