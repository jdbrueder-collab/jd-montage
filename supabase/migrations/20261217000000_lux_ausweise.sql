-- Ausweise für Luxemburg (Sammlung „luxausweis“: Badge social, A1-Bescheinigung):
--   Inhaber sehen und ändern alles, jeder andere liest nur seine eigenen (data.uid). meta und andere Mitarbeiter sehen nichts.
-- Alle übrigen Regeln bleiben exakt wie in 20261124000000_eigene_eintraege.sql.

-- Gehört die Datei zum Ausweis von jemand anderem? (läuft ohne RLS, damit die Prüfung alles sieht)
create or replace function public.asset_lux_fremd(p_name text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from docs d
    where d.col = 'luxausweis' and d.data->>'assetId' = p_name
      and coalesce(d.data->>'uid', '') <> coalesce(auth.uid()::text, '')
  );
$$;
grant execute on function public.asset_lux_fremd(text) to authenticated;

create index if not exists docs_lux_asset on public.docs ((data->>'assetId')) where col = 'luxausweis';

drop policy if exists docs_read on public.docs;
create policy docs_read on public.docs for select to authenticated using (
  is_owner()
  or (col in ('lohnsicht', 'anfragen') and id = auth.uid()::text)
  or (col in ('arbeitszeit', 'luxausweis') and is_member() and data->>'uid' = auth.uid()::text)
  or (col = 'fotos' and is_member() and (is_chef() or meine_rolle() = 'hersteller' or data->>'kat' = 'unterlagen' or data->>'von' = auth.uid()::text))
  or (col = 'reklamationen' and is_member() and (is_chef() or meine_rolle() = 'hersteller' or data->>'von' = auth.uid()::text))
  or (col not in ('finanzen', 'mails', 'lohn', 'lohnsicht', 'anfragen', 'zugang', 'arbeitszeit', 'fotos', 'reklamationen', 'luxausweis') and is_member())
);

drop policy if exists docs_write on public.docs;
create policy docs_write on public.docs for all to authenticated using (
  is_owner()
  or (col = 'anfragen' and id = auth.uid()::text)
  or (col = 'arbeitszeit' and is_member() and data->>'uid' = auth.uid()::text)
  or (col = 'fotos' and is_member() and (is_chef() or data->>'von' = auth.uid()::text))
  or (col = 'reklamationen' and is_member() and (is_chef() or meine_rolle() = 'hersteller' or data->>'von' = auth.uid()::text))
  or (col not in ('finanzen', 'mails', 'lohn', 'lohnsicht', 'anfragen', 'zugang', 'arbeitszeit', 'fotos', 'reklamationen', 'luxausweis') and is_member())
) with check (
  is_owner()
  or (col = 'anfragen' and id = auth.uid()::text)
  or (col = 'arbeitszeit' and is_member() and data->>'uid' = auth.uid()::text)
  or (col = 'fotos' and is_member() and (is_chef() or data->>'von' = auth.uid()::text))
  or (col = 'reklamationen' and is_member() and (is_chef() or meine_rolle() = 'hersteller' or data->>'von' = auth.uid()::text))
  or (col not in ('finanzen', 'mails', 'lohn', 'lohnsicht', 'anfragen', 'zugang', 'arbeitszeit', 'fotos', 'reklamationen', 'luxausweis') and is_member())
);

drop policy if exists assets_read on storage.objects;
create policy assets_read on storage.objects for select to authenticated
  using (bucket_id = 'assets' and public.is_member()
         and (public.is_owner() or not public.asset_lux_fremd(name))
         and (public.is_chef() or public.meine_rolle() = 'hersteller' or owner_id = auth.uid()::text or not public.asset_fremd(name)));
