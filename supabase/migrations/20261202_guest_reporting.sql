-- Run once in the Supabase SQL editor before enabling guest report writes.
-- Legacy auth.users foreign keys remain intact. Guest cookie hashes use separate
-- columns so anonymous visitors are never inserted as nonexistent auth users.
-- This migration does not disable RLS or grant browsers database privileges;
-- the Node backend continues to perform database operations with its server key.
begin;

alter table public.issues
  add column if not exists guest_reporter_id text,
  alter column reporter_id drop not null;

alter table public.confirmations
  add column if not exists guest_voter_id text,
  alter column voter_id drop not null;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.issues'::regclass
      and conname = 'issues_guest_reporter_id_format'
  ) then
    alter table public.issues add constraint issues_guest_reporter_id_format
      check (guest_reporter_id is null or guest_reporter_id ~ '^[0-9a-f]{64}$');
  end if;
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.confirmations'::regclass
      and conname = 'confirmations_guest_voter_id_format'
  ) then
    alter table public.confirmations add constraint confirmations_guest_voter_id_format
      check (guest_voter_id is null or guest_voter_id ~ '^[0-9a-f]{64}$');
  end if;
end $$;

create index if not exists issues_guest_reporter_id_idx
  on public.issues (guest_reporter_id)
  where guest_reporter_id is not null;

create unique index if not exists confirmations_issue_guest_voter_unique
  on public.confirmations (issue_id, guest_voter_id)
  where guest_voter_id is not null;

comment on column public.issues.guest_reporter_id is
  'SHA-256 of a server-issued HttpOnly visitor cookie; not an auth.users UUID.';
comment on column public.confirmations.guest_voter_id is
  'SHA-256 of a server-issued visitor cookie; unique per issue for guest confirmations.';

commit;
