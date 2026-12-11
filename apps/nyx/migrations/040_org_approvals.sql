-- Audit evidence binds the exported membership and request to the configured owner's key.
alter table nyx_org.events add column approval jsonb;
grant select (org) on nyx_org.deployment to nyx_app;
