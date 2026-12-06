-- Выполнить один раз в SQL Editor нового проекта Supabase.
create table public.champion_state (
 user_id uuid primary key references auth.users(id) on delete cascade,
 payload jsonb not null default '{}'::jsonb check (jsonb_typeof(payload)='object' and octet_length(payload::text) < 2000000),
 revision integer not null default 1 check (revision > 0)
);
alter table public.champion_state enable row level security;
revoke all on public.champion_state from anon, authenticated;
grant select, insert, update, delete on public.champion_state to authenticated;
create policy "read own" on public.champion_state for select to authenticated using (auth.uid() = user_id);
create policy "insert own" on public.champion_state for insert to authenticated with check (auth.uid() = user_id);
create policy "update own" on public.champion_state for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "delete own" on public.champion_state for delete to authenticated using (auth.uid() = user_id);
