-- Runs as nyx_owner. Meaning search moves to one embedder (BAAI/bge-base-en-v1.5) whose vectors have 768 numbers.
-- The old rows (made by another model, another length) are dropped and the background job re-embeds every page: search finds
-- nothing by meaning until that has run, and plain search is unaffected. Migration 013 is not edited: this one changes its column.
-- Needs pgvector like 013 (the "_needs_vector" name): skipped, and not recorded, when the extension is missing.

-- TRUNCATE rather than DELETE: it empties the table in one step and nothing else needs the old rows (the owner role bypasses row security, so a DELETE would also work).
truncate table nyx.page_embeddings;
alter table nyx.page_embeddings drop constraint page_embeddings_dim_matches;
alter table nyx.page_embeddings alter column embedding type public.vector(768);
alter table nyx.page_embeddings add constraint page_embeddings_dim_matches check (public.vector_dims(embedding) = dim and dim = 768);
