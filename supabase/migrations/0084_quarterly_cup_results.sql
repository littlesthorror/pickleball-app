-- Quarterly Cup placements (2026-11-30). Competitions already record final
-- placings in competition_results; Cups only stored a winner_team_id. From
-- 1 Jan 2027 finishing 1st/2nd/3rd earns a rating bonus (+15/+10/+5), so the
-- Cup's completion step now also writes the top three here, and the rating
-- replay (supabase/functions/*/replay.ts) reads this table alongside
-- competition_results. Nothing reads it before 1 Jan 2027.
create table if not exists public.quarterly_cup_results (
  id uuid primary key default gen_random_uuid(),
  cup_id uuid not null references public.quarterly_cups(id) on delete cascade,
  team_id uuid not null references public.quarterly_cup_teams(id) on delete cascade,
  placement int not null check (placement between 1 and 3),
  created_at timestamptz not null default now()
);

create index if not exists quarterly_cup_results_cup_idx on public.quarterly_cup_results (cup_id);

alter table public.quarterly_cup_results enable row level security;

create policy "cup results readable by any logged-in member"
  on public.quarterly_cup_results for select
  to authenticated
  using (true);

create policy "admins can add cup results"
  on public.quarterly_cup_results for insert
  to authenticated
  with check (public.is_admin());

create policy "admins can remove cup results"
  on public.quarterly_cup_results for delete
  to authenticated
  using (public.is_admin());
