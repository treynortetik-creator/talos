-- The opaque mark of the pairing that started the Lock Screen box (#1713): random, made by the phone, only for matching a token to its pairing.
-- Additive; a row from before it has none.
alter table core_follow_activity add column mark text;
