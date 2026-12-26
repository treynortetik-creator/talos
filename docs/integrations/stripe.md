# Stripe

Add an endpoint in the Stripe dashboard with the connection URL and the events checkout.session.completed,
checkout.session.async_payment_succeeded, checkout.session.async_payment_failed, invoice.paid, charge.dispute.created, customer.subscription.deleted, then paste its `whsec_…` signing secret. Verification:
`Stripe-Signature: t=…,v1=…` = hex HMAC-SHA256(secret, `{t}.{raw body}`); any `v1` may match, other schemes are ignored;
5 minute window; dedup on the event id. Disputes are high priority.
