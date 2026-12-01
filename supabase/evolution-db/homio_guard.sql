-- Aplicado em 2026-11-03 14:53 BRT no Postgres GERENCIADO DA EVOLUTION (DigitalOcean, cluster evolution-api),
-- como doadmin. NAO e migration do Supabase. Le: EF evolution-session-guard (usuario homio_guard).
-- Wiki: processos/processo_restaurar_sessao_evolution.md

-- Guarda da credencial da Evolution (WhatsApp Homio) — 2026-11-03
-- Guarda a ultima credencial REAL de cada instancia e registra quando a Evolution grava uma virgem por cima
-- (o `initAuthCreds()` da 2.3.7 depois de leitura falha no banco). Nao muda o que a Evolution grava.
-- Desfazer: drop trigger homio_guard_keep_last_good on public."Session"; drop schema homio_guard cascade;

create schema if not exists homio_guard;

create table if not exists homio_guard.session_last_good (
  session_id text primary key,              -- public."Session"."sessionId" = public."Instance".id
  creds      text not null,                 -- como a Evolution grava (JSON codificado duas vezes)
  me_id      text,
  saved_at   timestamptz not null default now()
);

create table if not exists homio_guard.session_overwrites (
  id            bigserial primary key,
  session_id    text not null,
  instance_name text,
  old_len       int,
  new_len       int,
  at            timestamptz not null default now(),
  restaurado_em timestamptz,                -- preenchido por quem restaurar (EF ou script)
  resultado     text
);
create index if not exists session_overwrites_pendentes on homio_guard.session_overwrites (at) where restaurado_em is null;

create or replace function homio_guard.keep_last_good() returns trigger
language plpgsql security definer set search_path = pg_catalog as $$
declare
  j jsonb;
  nome text;
begin
  begin
    j := (new.creds::jsonb #>> '{}')::jsonb;
  exception when others then
    return new;
  end;
  if j ? 'me' then
    insert into homio_guard.session_last_good (session_id, creds, me_id, saved_at)
    values (new."sessionId", new.creds, j->'me'->>'id', now())
    on conflict (session_id) do update
      set creds = excluded.creds, me_id = excluded.me_id, saved_at = excluded.saved_at;
  elsif tg_op = 'UPDATE' and old.creds is not null and length(old.creds) >= 1400 then
    select i.name into nome from public."Instance" i where i.id = new."sessionId";
    insert into homio_guard.session_overwrites (session_id, instance_name, old_len, new_len)
    values (new."sessionId", nome, length(old.creds), length(new.creds));
  end if;
  return new;
exception when others then
  return new;   -- nunca atrapalhar a escrita da Evolution
end $$;

drop trigger if exists homio_guard_keep_last_good on public."Session";
create trigger homio_guard_keep_last_good
  after insert or update of creds on public."Session"
  for each row execute function homio_guard.keep_last_good();

-- foto inicial: a credencial real de hoje de cada instancia
insert into homio_guard.session_last_good (session_id, creds, me_id, saved_at)
select s."sessionId", s.creds, ((s.creds::jsonb #>> '{}')::jsonb)->'me'->>'id', now()
from public."Session" s
where s.creds is not null and ((s.creds::jsonb #>> '{}')::jsonb) ? 'me'
on conflict (session_id) do nothing;

-- usuario da restauracao: le a guarda, le Instance, troca SO a coluna creds da Session
grant usage on schema homio_guard to homio_guard;
grant select on homio_guard.session_last_good to homio_guard;
grant select on homio_guard.session_overwrites to homio_guard;
grant update (restaurado_em, resultado) on homio_guard.session_overwrites to homio_guard;
grant usage on schema public to homio_guard;
grant select ("id", "name", "connectionStatus", "ownerJid", "updatedAt") on public."Instance" to homio_guard;
grant select ("sessionId", "creds"), update ("creds") on public."Session" to homio_guard;

-- 2026-11-03 (2ª parte): controle da EF evolution-session-guard
alter table homio_guard.session_overwrites add column if not exists avisado_em timestamptz;
alter table homio_guard.session_overwrites add column if not exists tentativas int not null default 0;
grant update (restaurado_em, resultado, avisado_em, tentativas) on homio_guard.session_overwrites to homio_guard;
