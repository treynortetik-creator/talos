-- A Nyx sign-in the owner's Mac has started and the browser has not finished yet. It says who asked, so the one return address
-- can hand the result to the right Mac. It holds no verifier, code or token: the Mac keeps the verifier, and the code is passed
-- on and forgotten. The state itself is kept only as a hash. A row is deleted when it is used and swept once it expires.
create table core_nyx_pending (
  state_hash text primary key,          -- sha256 hex of the 43-character state the Mac made
  workspace text not null,              -- the key id of the Mac that registered it
  consumer text not null,               -- which grant this is for (the Memory view first)
  client_id text not null,
  issuer text not null,                 -- the Nyx issuer the return must name, byte for byte
  created_at integer not null,
  expires_at integer not null
);
create index core_nyx_pending_workspace on core_nyx_pending (workspace);
