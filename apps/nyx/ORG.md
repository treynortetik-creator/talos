# Company deployments

Use a fresh Nyx database, private core and private admin listener per company. Run migrations before either listener starts. The first roster delivery enrolls the database. Talos supplies a stable deployment ID, membership UUIDs and team UUIDs. Allocate a new membership UUID on every rehire. The Nyx user, private pages, usage records and OAuth grants belong to a single membership.

## Sign-in

Set `NYX_ORG_ID` on core and web. On core set the exact HTTPS `NYX_OIDC_ISSUER`, `NYX_OIDC_CLIENT_ID` and `NYX_OIDC_CLIENT_SECRET`. Register `<NYX_PUBLIC_URL>/auth/oidc/callback` at the issuer. The provider must support discovery, RS256 ID tokens, S256 PKCE and client-secret POST. The verified issuer and subject must match an active roster entry. Org mode closes the password, Google and development login paths. An enrolled database refuses standalone startup.

## Talos admin connection

Run `node src/org-admin-cli.ts` from the core image on a private network. The HTTP listener defaults to `127.0.0.1:3940`. Put a TLS reverse proxy on the same host and have Talos connect to its private HTTPS address. Configure the upstream with `NYX_ORG_ADMIN_HOST` and `NYX_ORG_ADMIN_PORT`. Binding outside a numeric loopback address requires `NYX_ORG_ADMIN_ALLOW_NON_LOOPBACK=1`. Use that setting only on an isolated link accessible to the proxy. Keep this listener off the public edge.

Supply `NYX_ORG_ID`, `NYX_OIDC_ISSUER`, the owner's Ed25519 PEM public key in `NYX_EXPORT_OWNER_PUBLIC_KEY`, and a dedicated database login in `NYX_ORG_ADMIN_DATABASE_URL`. Keep the owner's signing key exclusively under the owner's control. The public core keeps its existing `nyx_app` login.

Provision the private listener's database login with BYPASSRLS and grants limited to this database. For a login named `nyx_org_service`, apply these grants after migration.

```sql
grant usage on schema nyx, nyx_org to nyx_org_service;
grant execute on function nyx.now() to nyx_org_service;
grant select, insert on nyx_org.deployment, nyx_org.events to nyx_org_service;
grant select, insert, update on nyx_org.members to nyx_org_service;
grant usage on sequence nyx_org.events_id_seq to nyx_org_service;
grant select, insert, update on nyx.users, nyx.teams to nyx_org_service;
grant select, insert, delete on nyx.team_members to nyx_org_service;
grant select, delete on nyx.sessions, nyx.oauth_requests, nyx.import_tokens to nyx_org_service;
grant select, update on nyx.oauth_families, nyx.imports to nyx_org_service;
grant select on nyx.audit_log, nyx.runs, nyx.pages, nyx.page_versions, nyx.open_items to nyx_org_service;
```

Configure `NYX_ORG_ADMIN_CLIENTS` as a JSON array. Each entry contains a unique service `id`, the lowercase hex SHA-256 `hash` of a random bearer secret, and a `scopes` array. Give reporting clients only `audit` and `usage`. Provision the independent export service with `export`. Talos authenticates its human operators before making service requests.

All operations below live under `/internal/org/{org}/`, require an `Authorization: Bearer` header, and require the scope with the operation's name. POST bodies use JSON.

| Operation | Contract |
| --- | --- |
| POST sync | Send `membership`, `issuer`, `subject`, display `name`, positive integer `revision`, `status` (active, suspended or departed), optional boolean `companyCurator`, and the full `teams` array of `{id,name,curator}`. A delivery replaces the membership's previous team grants. Send an explicit departed record on removal. |
| POST suspend | Send the same full record for an existing membership, with suspended status and a greater revision. The response confirms committed Nyx revocation. |
| POST end-sessions | Send `membership` and a unique `request_id` UUID. Retry with the same ID to receive confirmation without revoking newly issued sessions. |
| GET audit | Returns lifecycle and export events. Add `feed=activity` for content-free member actions. Page with the last returned event `id` as `after`. |
| GET usage | Returns per-membership action and run counts, sync time, revision, membership status and locally observed pending revocation. Page with the last membership UUID as `after`. |
| POST export | Submit the signed single-use approval below. A successful response contains retained Mine pages, page versions and open items for delivery to Head Museum. |

Talos should keep a revocation pending in its durable work queue until Nyx confirms the requested revision. Retry an outage or lost response with the original delivery. Identical roster deliveries return the existing Nyx user ID. A 409 indicates an obsolete or conflicting delivery, a reused export approval, or a terminal membership. Reconcile against the current Talos revision before issuing another command. Each report includes an observation time and up to 250 rows. Nyx can report deliveries it has received. Talos owns the status of deliveries still in its queue and must revalidate offline device work before dispatch.

Suspension revokes sessions and OAuth connections, cancels staged imports and clears team grants in one transaction. Offboarding keeps Mine material, approved shared pages and attribution. Rehire starts with a fresh Nyx user and requires new grants.

## Owner authorization for Head Museum

For each export, the owner signs the UTF-8 bytes of `JSON.stringify(["head-museum-export", org, membership, request_id, expires])` with Ed25519. Use a fresh UUID for `request_id` and a Unix timestamp in seconds no more than five minutes ahead for `expires`. Send `{membership, request_id, expires, signature}`, encoding the signature as unpadded base64url. The destination, company, departed membership, request and expiry are all bound by the signature.

Nyx records the owner key fingerprint, signed approval and calling service, and consumes the request ID in the export transaction before sending content. If the response is lost after commit, check the audit feed and obtain fresh owner authorization before exporting again. Report readers receive metadata only.
