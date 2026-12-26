-- One time: phones removed before a removal took these rows along (auth/core.ts revokeDevice) leave no push token and no notification
-- keys behind. Nothing used them any more: every reader asks for a pinned, unrevoked device. In `auth`, because `core` runs first and
-- a new database has no auth_devices then. Only deletes, so an older relay runs on it unchanged.
delete from core_push_devices where device_id in (select id from auth_devices where revoked = 1);
delete from core_native_grants where device_id in (select id from auth_devices where revoked = 1);
delete from core_native_act_devices where device_id in (select id from auth_devices where revoked = 1);
