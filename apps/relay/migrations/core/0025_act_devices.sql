-- One row per phone: the act-device certificate its device key signed (`native.act_device`), kept exactly as received. It
-- holds only the public half of a key made in the phone's Secure Enclave, which may Approve a card from its notification.
-- It has no expiry. A revoked or un-pinned device's row is ignored at read time (join on auth_devices).
create table core_native_act_devices (
  device_id text primary key,           -- d_...
  act_pub text not null,                -- base64url, 65-byte P-256 point
  cert_json text not null,              -- the signed object, byte for byte
  created_at integer not null
);
