-- Media blobs are content-addressed (media/<id>.<sha256>.bin): the row names the exact file that holds its bytes, so a replaced
-- file can never pair a new row with old bytes. NULL = a row written before this, whose blob is the legacy media/<id>.bin.
-- Additive: an older build ignores the column (and would read media/<id>.bin, which a new upload no longer writes).
alter table core_media add column blob_name text;
