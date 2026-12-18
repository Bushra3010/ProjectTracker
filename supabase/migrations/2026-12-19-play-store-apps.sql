-- Lets the tracker save Play Store apps (kind = 'apps'). Run once in Supabase → SQL Editor.
-- Only widens the list of allowed kinds; no existing data is changed.
alter table public.items drop constraint if exists items_kind_check;
alter table public.items add constraint items_kind_check
  check (kind in ('records','retainers','marketing','expenses','todos','accounts','apps'));
