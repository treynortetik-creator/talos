-- Runs as nyx_owner. Meaning search: one embedding per page, kept beside the page.
-- The "_needs_vector" part of the file name matters: the migrate step (src/migrate.ts) applies this file only when the pgvector extension is
-- installed in the database, and otherwise skips it WITHOUT recording it, so meaning search stays off and a later run (after pgvector is
-- available) applies it. Nothing else in Nyx depends on this file.

-- The vector is stored with the model that made it and its length. The model id carries the weights' hash prefix, so a different model
-- never looks like the same one. Search only compares vectors of its own model; the embedding job replaces a row made by another model.
create table nyx.page_embeddings (
  page_id uuid primary key references nyx.pages (id) on delete cascade,
  page_version int not null,
  model text not null check (length(model) between 1 and 200),
  dim int not null check (dim between 1 and 4096),
  embedding public.vector not null,
  embedded_at timestamptz not null default now(),
  constraint page_embeddings_dim_matches check (public.vector_dims(embedding) = dim)
);
alter table nyx.page_embeddings enable row level security; alter table nyx.page_embeddings force row level security;
-- An embedding is reachable only through a page the reader can already see: the subquery on nyx.pages runs under the pages read policy.
create policy page_embeddings_read on nyx.page_embeddings for select to nyx_app
  using (exists (select 1 from nyx.pages p where p.id = page_id));
grant select on nyx.page_embeddings to nyx_app; -- no insert, update or delete: only embed_store below writes

-- The embedding job has no person. These two definer functions are its whole reach: it reads the text of current pages that still need a
-- vector for the named model, and stores one vector for the page version it was made from (a stale version is refused).
create function nyx.embed_pending(p_model text, p_limit int) returns table (id uuid, version int, doc text)
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select p.id, p.version,
         pg_catalog.left(p.title || E'\n' || nyx.alias_text(p.aliases) || E'\n' || p.one_line || E'\n' || p.body, 8000)
    from nyx.pages p
   where p.status = 'current'
     and not exists (select 1 from nyx.page_embeddings e where e.page_id = p.id and e.page_version = p.version and e.model = p_model)
   order by p.updated_at desc
   limit case when p_limit < 1 then 1 when p_limit > 64 then 64 else p_limit end
$$;

create function nyx.embed_store(p_page uuid, p_version int, p_model text, p_dim int, p_vec text) returns boolean
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
begin
  if not exists (select 1 from nyx.pages p where p.id = p_page and p.version = p_version and p.status = 'current') then return false; end if;
  insert into nyx.page_embeddings (page_id, page_version, model, dim, embedding)
  values (p_page, p_version, p_model, p_dim, p_vec::public.vector)
  on conflict (page_id) do update
    set page_version = excluded.page_version, model = excluded.model, dim = excluded.dim, embedding = excluded.embedding, embedded_at = pg_catalog.now();
  return true;
end $$;

revoke execute on function nyx.embed_pending(text, int), nyx.embed_store(uuid, int, text, int, text) from public;
grant execute on function nyx.embed_pending(text, int), nyx.embed_store(uuid, int, text, int, text) to nyx_app;
