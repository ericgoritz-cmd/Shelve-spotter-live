-- Shelf Spotter shared map: paste all of this into Supabase > SQL Editor > New query, then click Run.
-- Safe to run more than once.

-- One row per "Save spot" from any shopper.
create table if not exists public.spots (
  id          uuid primary key default gen_random_uuid(),
  created_at  timestamptz not null default now(),
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  store       text not null check (length(store) between 3 and 120),   -- "Dollar General | sahuarita"
  item        text not null check (length(item) between 2 and 200),
  item_key    text not null check (length(item_key) between 2 and 200), -- brand + key words, for matching
  cat         text,
  aisle       text check (length(aisle) <= 20),
  zone        text check (length(zone) <= 40),
  level       text check (length(level) <= 20),
  note        text check (length(note) <= 200),
  price       numeric(8,2),
  status      text not null default 'found' check (status in ('found', 'out'))  -- 'out' = not on the shelf that day
);
alter table public.spots add column if not exists status text not null default 'found' check (status in ('found', 'out'));
create index if not exists spots_store_idx on public.spots (store, created_at desc);

-- Lock the table down: shoppers can add their own spots and delete their own mistakes.
-- Nobody can read the table directly, so nobody can download the whole map.
alter table public.spots enable row level security;
drop policy if exists "add own spots" on public.spots;
create policy "add own spots" on public.spots for insert to authenticated with check (user_id = auth.uid());
drop policy if exists "delete own spots" on public.spots;
create policy "delete own spots" on public.spots for delete to authenticated using (user_id = auth.uid());
revoke select, update on public.spots from anon, authenticated;
grant insert, delete on public.spots to authenticated;

-- The only way to read: the spots for ONE store, newest first. Found spots count for 6 months;
-- "not on the shelf" reports only count for 18 hours (that day).
-- Shows how many different shoppers saved each answer, never who they are.
drop function if exists public.spots_for_store(text);
create or replace function public.spots_for_store(p_store text)
returns table (item text, item_key text, cat text, aisle text, zone text, level text, note text,
               last_seen timestamptz, shoppers bigint, mine boolean, status text)
language sql stable security definer set search_path = public as $$
  select max(item), item_key, max(cat), aisle, zone, level, max(note),
         max(created_at), count(distinct user_id), bool_or(user_id = auth.uid()), status
  from public.spots
  where store = p_store and auth.uid() is not null
    and created_at > now() - case when status = 'out' then interval '18 hours' else interval '6 months' end
  group by item_key, aisle, zone, level, status
  order by max(created_at) desc
  limit 500;
$$;
revoke all on function public.spots_for_store(text) from public, anon;
grant execute on function public.spots_for_store(text) to authenticated;
