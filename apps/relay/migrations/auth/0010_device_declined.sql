-- Whether the Mac's last answer to a device that never was pinned is N. Such a device keeps its link to its passkey (an N answers
-- one code, and a y to another can still pin it), but it is not waiting for a y, so it does not keep that passkey alive.
alter table auth_devices add column declined integer not null default 0;
