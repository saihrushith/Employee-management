-- Applied to the live Supabase project as migration 'alerts_inbox_seen_marker' (applied by hand through the Supabase connector).
-- Exact SQL as applied. Earlier schema changes were applied directly and are NOT all in this folder, so this is a record, not a rebuild script.


alter table public.profiles add column if not exists alerts_seen_until timestamptz;

create or replace function public.rpc_ack_alerts() returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_manager() then raise exception 'managers only'; end if;
  update profiles set alerts_seen_until = now() where id = auth.uid();
end $$;

revoke execute on all functions in schema public from public, anon;
grant execute on all functions in schema public to authenticated;
