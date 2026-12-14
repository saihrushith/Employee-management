-- Applied to the live Supabase project as migration 'chat_messages'. Exact SQL as applied; a record, not a rebuild script.

create table public.messages (
  id bigint generated always as identity primary key,
  employee_id uuid not null references public.profiles(id) on delete cascade,
  sender_id uuid not null references public.profiles(id) on delete cascade,
  body text not null check (char_length(body) between 1 and 2000),
  created_at timestamptz not null default now(),
  read_at timestamptz
);
create index messages_thread_idx on public.messages (employee_id, id desc);
alter table public.messages enable row level security;
-- each employee sees only their own thread with the manager; the manager sees all threads
create policy msg_read on public.messages for select using (employee_id = auth.uid() or public.is_manager());
-- writes happen only through the two functions below
revoke all on public.messages from anon;
revoke insert, update, delete on public.messages from authenticated;
grant select on public.messages to authenticated;

create or replace function public.rpc_send_message(p_employee uuid, p_body text) returns bigint
language plpgsql security definer set search_path = public as $$
declare v_emp uuid; v_id bigint; v_body text := btrim(coalesce(p_body, ''));
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  if v_body = '' or char_length(v_body) > 2000 then raise exception 'bad message'; end if;
  if public.is_manager() then
    select id into v_emp from public.profiles where id = p_employee and role = 'employee';
    if v_emp is null then raise exception 'no such employee'; end if;
  else
    v_emp := auth.uid();
  end if;
  if (select count(*) from public.messages where sender_id = auth.uid() and created_at > now() - interval '10 seconds') >= 10 then
    raise exception 'slow down';
  end if;
  insert into public.messages(employee_id, sender_id, body) values (v_emp, auth.uid(), v_body) returning id into v_id;
  return v_id;
end $$;

create or replace function public.rpc_mark_read(p_employee uuid default null) returns integer
language plpgsql security definer set search_path = public as $$
declare v_emp uuid; n integer;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  v_emp := case when public.is_manager() then p_employee else auth.uid() end;
  update public.messages set read_at = now() where employee_id = v_emp and sender_id <> auth.uid() and read_at is null;
  get diagnostics n = row_count;
  return n;
end $$;

revoke all on function public.rpc_send_message(uuid, text) from public, anon;
revoke all on function public.rpc_mark_read(uuid) from public, anon;
grant execute on function public.rpc_send_message(uuid, text) to authenticated;
grant execute on function public.rpc_mark_read(uuid) to authenticated;

alter publication supabase_realtime add table public.messages;
