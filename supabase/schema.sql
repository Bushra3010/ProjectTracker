-- Foundly Tracker — Supabase database setup.
-- Run this once: Supabase dashboard → SQL Editor → New query → paste all of this → Run.
-- BEFORE running, put your two email addresses in the INSERT at the bottom.

-- 1. Who may use the tracker. Only emails in this table can read or change anything.
create table if not exists public.allowed_users (
  email text primary key
);
alter table public.allowed_users enable row level security;
-- (No policies on purpose: the list can only be changed here in the SQL editor.)

create or replace function public.am_i_allowed()
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (select 1 from allowed_users where lower(email) = lower(auth.jwt() ->> 'email'));
$$;
grant execute on function public.am_i_allowed() to authenticated;

-- 2. All tracker data. One row per lead/project, retainer, channel, expense, to-do or company login.
create table if not exists public.items (
  id          text primary key,
  kind        text not null check (kind in ('records','retainers','marketing','expenses','todos','accounts','apps')),
  data        jsonb not null,
  version     integer not null default 1,
  updated_at  timestamptz not null default now(),
  updated_by  text
);
create index if not exists items_kind_idx on public.items (kind);
alter table public.items enable row level security;
-- Signed-in users may use the table; the policies below still limit it to allowed_users.
revoke all on public.items from anon;
grant select, insert, update, delete on public.items to authenticated;

drop policy if exists "team can read"   on public.items;
drop policy if exists "team can add"    on public.items;
drop policy if exists "team can change" on public.items;
drop policy if exists "team can delete" on public.items;
create policy "team can read"   on public.items for select to authenticated using (public.am_i_allowed());
create policy "team can add"    on public.items for insert to authenticated with check (public.am_i_allowed());
create policy "team can change" on public.items for update to authenticated using (public.am_i_allowed()) with check (public.am_i_allowed());
create policy "team can delete" on public.items for delete to authenticated using (public.am_i_allowed());

-- 3. On every save: bump the version (so two people can't silently overwrite each other),
--    stamp who saved it, and refuse anything that looks like a password or API key.
create or replace function public.items_before_write()
returns trigger
language plpgsql
as $$
declare t text := new.data::text;
begin
  if t ~* '(pass(word)?|pswrd|pswd|pwd|secret|token|api[ _-]?key)\s*[:=–-]\s*[^\s"]'
     or t ~  '(rzp|sk|pk|rk)_(live|test)_[A-Za-z0-9]{6,}'
     or t ~  'ghp_[A-Za-z0-9]{20,}'
     or t ~  'eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}'
     or t ~  '-----BEGIN [A-Z ]*PRIVATE KEY-----' then
    raise exception 'Refused: this looks like a password or API key. Keep it in your password manager.'
      using errcode = 'check_violation';
  end if;
  if tg_op = 'UPDATE' then
    new.version := old.version + 1;
  end if;
  new.updated_at := now();
  new.updated_by := coalesce(auth.jwt() ->> 'email', new.updated_by);
  return new;
end;
$$;
drop trigger if exists items_before_write on public.items;
create trigger items_before_write before insert or update on public.items
  for each row execute function public.items_before_write();

-- 4. Live updates: when one of you changes something, the other's screen updates.
do $$ begin
  alter publication supabase_realtime add table public.items;
exception when duplicate_object then null; end $$;

-- 5. YOUR TWO EMAILS — change these, then run.
insert into public.allowed_users (email) values
  ('you@example.com'),
  ('teammate@example.com')
on conflict do nothing;
