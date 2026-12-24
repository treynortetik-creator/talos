-- Lock Screen box (#1713): `shown` = what the box last showed, as a JSON list of "<opaque row ref>|<state>" (never a name); it lets the relay
-- show "No news" after a restart, and is what a swipe-away is judged against. `swiped` = a copy of `shown` taken when the owner swiped the
-- box away: no new box starts until a row that is not in it waits or begins to work. Additive.
alter table core_follow_activity add column shown text;
alter table core_follow_activity add column swiped text;
