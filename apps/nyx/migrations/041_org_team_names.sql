-- Talos supplies team IDs. Display names may overlap while roster deliveries arrive.
alter table nyx.teams add column org_managed boolean not null default false;
alter table nyx.teams drop constraint teams_name_key;
create unique index standalone_team_name on nyx.teams (name) where not org_managed;
