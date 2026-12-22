-- Verlauf je Auftrag (Wunsch 22.12.2026): wer hat wann was eingetragen oder geändert.
-- Die Datenbank schreibt ihn selbst mit (Trigger), die App kann ihn weder ändern noch löschen.
-- Gelesen wird er über die Server-Funktion sync (nur Inhaber).

create table if not exists public.verlauf (
  nr      bigserial primary key,
  auftrag text not null,
  am      timestamptz not null default now(),
  uid     uuid,
  art     text not null,          -- auftrag | foto | notiz
  felder  text[],                  -- geänderte Bereiche des Auftrags (z. B. bericht, einsatz, termin)
  text    text
);
create index if not exists verlauf_auftrag on public.verlauf (auftrag, am desc);
alter table public.verlauf enable row level security; -- keine Regeln = aus der App kein Zugriff (nur Server)
revoke all on public.verlauf from anon, authenticated;

-- Welche obersten Felder haben sich geändert?
create or replace function public.verlauf_felder(a jsonb, b jsonb) returns text[]
language sql immutable as $$
  select coalesce(array_agg(k order by k), '{}') from (
    select k from jsonb_object_keys(coalesce(a, '{}') || coalesce(b, '{}')) k
    where (a -> k) is distinct from (b -> k)
      and k not in ('gelesen', 'updatedAt', 'aktualisiert', '_routeVersucht')
  ) x;
$$;

create or replace function public.verlauf_mitschreiben() returns trigger
language plpgsql security definer set search_path = public as $$
declare f text[]; aid text;
begin
  if tg_op = 'DELETE' then
    if old.col = 'auftraege' then insert into verlauf (auftrag, uid, art, text) values (old.id, auth.uid(), 'auftrag', 'Auftrag gelöscht'); end if;
    if old.col = 'fotos' and old.data ? 'auftragId' then
      insert into verlauf (auftrag, uid, art, text) values (old.data->>'auftragId', auth.uid(), 'foto', 'Foto gelöscht: ' || coalesce(old.data->>'kat', '') || ' ' || coalesce(old.data->>'position', ''));
    end if;
    return old;
  end if;
  if new.col = 'auftraege' then
    f := verlauf_felder(case when tg_op = 'UPDATE' then old.data else null end, new.data);
    if array_length(f, 1) > 0 then
      insert into verlauf (auftrag, uid, art, felder) values (new.id, auth.uid(), 'auftrag', f);
    end if;
  elsif new.col = 'fotos' and tg_op = 'INSERT' and new.data ? 'auftragId' then
    insert into verlauf (auftrag, uid, art, text) values (new.data->>'auftragId', auth.uid(), 'foto',
      'Foto ' || coalesce(new.data->>'kat', '') || coalesce(' · ' || nullif(new.data->>'position', ''), '') || case when (new.data->>'galerie') = 'true' then ' (aus der Galerie)' else '' end);
  end if;
  return new;
end $$;

drop trigger if exists verlauf_docs on public.docs;
create trigger verlauf_docs after insert or update or delete on public.docs
  for each row execute function public.verlauf_mitschreiben();
