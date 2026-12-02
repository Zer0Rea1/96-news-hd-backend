-- Expand public.activity_log into a unified audit trail across all admin operations
-- while staying backwards compatible with existing reporter RPC inserts.

alter table public.activity_log
  alter column reporter_id drop not null,
  alter column reporter_name set default '',
  alter column serial_number set default '';

alter table public.activity_log
  drop constraint if exists activity_log_action_check;

alter table public.activity_log
  add column if not exists category text not null default 'reporter',
  add column if not exists target_type text not null default 'reporter',
  add column if not exists target_id text not null default '',
  add column if not exists target_name text not null default '',
  add column if not exists summary text not null default '';

update public.activity_log
set target_id = coalesce(reporter_id::text, ''),
    target_name = coalesce(reporter_name, '')
where target_id = '' and (reporter_id is not null or reporter_name <> '');

create index if not exists activity_log_category_created_idx
  on public.activity_log (category, created_at desc, id desc);
