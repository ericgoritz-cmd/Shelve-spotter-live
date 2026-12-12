-- Shelf Spotter self-learning: paste all of this into Supabase > SQL Editor > New query, then click Run.
-- Safe to run more than once. Run supabase-setup.sql first (it already is, on the live project).
--
-- What it adds:
--   scans          one row per find or Ask AI answer: what was matched, how, the words read, and a photo path
--   learned        what the app learned about an item (barcode number, words on the package), shared with the team
--   reviewers      who may open the review page (only you; see the last step at the bottom)
--   scan-photos    a private storage bucket for the scan photos (about 100-200 KB each)
--
-- Shoppers can only ADD scans and photos. Nobody but a reviewer can read them back, and only through the review page.

-- ---------- Scans ----------
create table if not exists public.scans (
  id           uuid primary key,                       -- made on the phone, so it can be marked later without reading the table
  created_at   timestamptz not null default now(),
  user_id      uuid not null default auth.uid() references auth.users(id) on delete cascade,
  app_version  text check (length(app_version) <= 20),
  store        text check (length(store) <= 120),
  item         text not null check (length(item) between 1 and 200),
  item_key     text check (length(item_key) <= 200),
  method       text not null check (method in ('tag', 'label', 'color', 'barcode', 'learned', 'ai')),
  found        boolean not null default true,          -- false = the AI looked and didn't see it
  score        real,
  matched      text check (length(matched) <= 200),    -- the words or barcode that made the match
  box          real[] check (box is null or array_length(box, 1) = 4),  -- [left, top, right, bottom] in frame pixels
  frame_w      int,
  frame_h      int,
  ai           jsonb check (ai is null or pg_column_size(ai) < 4000),            -- the AI's answer
  local_best   jsonb check (local_best is null or pg_column_size(local_best) < 2000), -- what the local matcher had before the AI was asked
  ocr          jsonb check (ocr is null or pg_column_size(ocr) < 60000),         -- words read from the frame, so the matcher can be replayed
  photo_path   text check (length(photo_path) <= 200),
  verdict      text check (verdict in ('right', 'wrong')),  -- 'right' = shopper moved on to the next item; 'wrong' = tapped Wrong item?
  verdict_at   timestamptz,
  -- Review queue: every Wrong item? tap and every AI answer waits here for you. Only 'approved' rows are used for retraining.
  review       text not null default 'none' check (review in ('none', 'pending', 'approved', 'rejected')),
  fixed_item   text check (length(fixed_item) <= 200),  -- your corrected label, if the item name was wrong
  fixed_box    real[] check (fixed_box is null or array_length(fixed_box, 1) = 4), -- your corrected spot, in frame pixels
  fixed_found  boolean,                                 -- your call: was the item really in this photo?
  reviewed_at  timestamptz
);
create index if not exists scans_review_idx on public.scans (review, created_at desc);
create index if not exists scans_created_idx on public.scans (created_at desc);

alter table public.scans enable row level security;
drop policy if exists "add own scans" on public.scans;
create policy "add own scans" on public.scans for insert to authenticated
  with check (user_id = auth.uid() and review in ('none', 'pending') and fixed_item is null and fixed_box is null and fixed_found is null and reviewed_at is null);
revoke select, update, delete on public.scans from anon, authenticated;
grant insert on public.scans to authenticated;

-- ---------- Learned answers (shared memory) ----------
create table if not exists public.learned (
  id          uuid primary key default gen_random_uuid(),
  created_at  timestamptz not null default now(),
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  scan_id     uuid references public.scans(id) on delete cascade,
  item        text not null check (length(item) between 2 and 200),
  item_key    text not null check (length(item_key) between 2 and 200),
  brand       text not null check (length(brand) between 2 and 60),   -- first key word of the item, for lookups
  code        text check (code ~ '^[0-9]{10,14}$'),
  label_text  text check (length(label_text) <= 120),
  source      text not null check (source in ('ai', 'tag', 'label', 'barcode', 'learned')),
  bad         boolean not null default false,          -- set when a shopper or a reviewer says it was wrong
  check (code is not null or label_text is not null)
);
create index if not exists learned_brand_idx on public.learned (brand, created_at desc);
alter table public.learned enable row level security;
drop policy if exists "add own learned" on public.learned;
create policy "add own learned" on public.learned for insert to authenticated with check (user_id = auth.uid() and bad = false);
revoke select, update, delete on public.learned from anon, authenticated;
grant insert on public.learned to authenticated;

-- Read what the team learned about one brand. Answers marked wrong are left out.
drop function if exists public.learned_for(text);
create or replace function public.learned_for(p_brand text)
returns table (item text, code text, label_text text, source text, shoppers bigint, last_seen timestamptz)
language sql stable security definer set search_path = public as $$
  select max(l.item), l.code, l.label_text, max(l.source), count(distinct l.user_id), max(l.created_at)
  from public.learned l
  left join public.scans s on s.id = l.scan_id
  where l.brand = upper(p_brand) and auth.uid() is not null and not l.bad
    and coalesce(s.review, 'none') <> 'rejected'
    and l.created_at > now() - interval '1 year'
  group by l.item_key, l.code, l.label_text
  order by count(distinct l.user_id) desc, max(l.created_at) desc
  limit 200;
$$;
revoke all on function public.learned_for(text) from public, anon;
grant execute on function public.learned_for(text) to authenticated;

-- A shopper marks their own scan right or wrong. Wrong goes into your review queue and stops it being reused.
drop function if exists public.mark_scan(uuid, text);
create or replace function public.mark_scan(p_id uuid, p_verdict text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_verdict not in ('right', 'wrong') then raise exception 'bad verdict'; end if;
  update public.scans set verdict = p_verdict, verdict_at = now(),
         review = case when p_verdict = 'wrong' and review in ('none', 'pending') then 'pending' else review end
   where id = p_id and user_id = auth.uid();
  if p_verdict = 'wrong' then
    update public.learned set bad = true where scan_id = p_id and user_id = auth.uid();
  end if;
end $$;
revoke all on function public.mark_scan(uuid, text) from public, anon;
grant execute on function public.mark_scan(uuid, text) to authenticated;

-- ---------- Reviewers (only you) ----------
create table if not exists public.reviewers (user_id uuid primary key references auth.users(id) on delete cascade);
alter table public.reviewers enable row level security;
revoke all on public.reviewers from anon, authenticated;

create or replace function public.is_reviewer() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.reviewers where user_id = auth.uid());
$$;
revoke all on function public.is_reviewer() from public, anon;
grant execute on function public.is_reviewer() to authenticated;

-- The review queue. p_review: 'pending' (default), 'approved', 'rejected', or 'wrong' (every Wrong item? tap).
drop function if exists public.review_queue(text, int);
create or replace function public.review_queue(p_review text default 'pending', p_limit int default 50)
returns table (id uuid, created_at timestamptz, store text, item text, method text, found boolean, score real, matched text,
               box real[], frame_w int, frame_h int, ai jsonb, local_best jsonb, photo_path text, verdict text,
               review text, fixed_item text, fixed_box real[], fixed_found boolean)
language sql stable security definer set search_path = public as $$
  select s.id, s.created_at, s.store, s.item, s.method, s.found, s.score, s.matched, s.box, s.frame_w, s.frame_h, s.ai, s.local_best,
         s.photo_path, s.verdict, s.review, s.fixed_item, s.fixed_box, s.fixed_found
  from public.scans s
  where public.is_reviewer()
    and (case when p_review = 'wrong' then s.verdict = 'wrong' else s.review = p_review end)
  order by s.created_at desc
  limit least(greatest(p_limit, 1), 200);
$$;
revoke all on function public.review_queue(text, int) from public, anon;
grant execute on function public.review_queue(text, int) to authenticated;

-- Approve or reject one scan, with your fixes. Rejecting also stops anything learned from it being reused.
drop function if exists public.review_scan(uuid, text, text, real[], boolean);
create or replace function public.review_scan(p_id uuid, p_review text, p_fixed_item text, p_fixed_box real[], p_fixed_found boolean)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_reviewer() then raise exception 'reviewers only'; end if;
  if p_review not in ('approved', 'rejected', 'pending') then raise exception 'bad review'; end if;
  update public.scans set review = p_review, reviewed_at = now(),
         fixed_item = nullif(trim(p_fixed_item), ''), fixed_box = p_fixed_box, fixed_found = p_fixed_found
   where id = p_id;
  update public.learned set bad = (p_review = 'rejected' or coalesce(p_fixed_found, true) = false) where scan_id = p_id;
end $$;
revoke all on function public.review_scan(uuid, text, text, real[], boolean) from public, anon;
grant execute on function public.review_scan(uuid, text, text, real[], boolean) to authenticated;

-- Queue counts for the review page header.
create or replace function public.review_counts()
returns table (review text, n bigint) language sql stable security definer set search_path = public as $$
  select review, count(*) from public.scans where public.is_reviewer() and review <> 'none' group by review;
$$;
revoke all on function public.review_counts() from public, anon;
grant execute on function public.review_counts() to authenticated;

-- ---------- Photo bucket (private) ----------
-- 300 KB cap per photo; the app sends about 100-200 KB. The free plan's 1 GB holds roughly 6,000 photos.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('scan-photos', 'scan-photos', false, 300000, array['image/jpeg'])
on conflict (id) do update set public = false, file_size_limit = 300000, allowed_mime_types = array['image/jpeg'];

-- Shoppers can put photos only in their own folder, and can't read anyone's (their own included).
drop policy if exists "scan photos: add own" on storage.objects;
create policy "scan photos: add own" on storage.objects for insert to authenticated
  with check (bucket_id = 'scan-photos' and (storage.foldername(name))[1] = auth.uid()::text);
-- Only reviewers can view them (the review page asks for a short-lived link per photo).
drop policy if exists "scan photos: reviewers read" on storage.objects;
create policy "scan photos: reviewers read" on storage.objects for select to authenticated
  using (bucket_id = 'scan-photos' and public.is_reviewer());

-- ---------- LAST STEP: make yourself the reviewer ----------
-- Put your own Shelf Spotter sign-in email between the quotes, then run just this line (select it, then Run).
-- Keep your email out of GitHub: this file is public, so don't save it here.
-- insert into public.reviewers (user_id) select id from auth.users where email = 'YOUR-EMAIL-HERE' on conflict do nothing;
