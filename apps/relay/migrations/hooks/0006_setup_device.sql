-- The device that made a connection or last renewed its secret. Null: not known (an older connection, or its device was removed).
-- Additive: an older build ignores the column, and a connection it makes has none.
alter table hooks_connections add column setup_device_id text;
