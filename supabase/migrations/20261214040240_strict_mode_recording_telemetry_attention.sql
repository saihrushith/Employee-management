-- Applied to the live Supabase project as migration 'strict_mode_recording_telemetry_attention' (applied by hand through the Supabase connector).
-- Exact SQL as applied. Earlier schema changes were applied directly and are NOT all in this folder, so this is a record, not a rebuild script.


-- ============ Strict mode: consent, recordings, telemetry, attention, audit (additive only) ============

alter table public.settings
  add column if not exists attn_away_s int not null default 15,
  add column if not exists attn_look_s int not null default 20,
  add column if not exists retention_days int not null default 14,
  add column if not exists policy_version int not null default 2,
  add column if not exists rec_segment_s int not null default 120,
  add column if not exists telemetry_s int not null default 60,
  add column if not exists record_lunch boolean not null default false;

alter table public.profiles
  add column if not exists record_screen boolean not null default false,
  add column if not exists record_camera boolean not null default false,
  add column if not exists alert_popups boolean not null default false;

alter table public.presence
  add column if not exists attention text not null default 'ok',
  add column if not exists attention_since timestamptz;

alter table public.attendance
  add column if not exists distracted_seconds int not null default 0;

-- ---- consent ----
create table if not exists public.policy_versions (
  version int primary key,
  body text not null,
  camera_addendum text not null default '',
  created_at timestamptz not null default now()
);
create table if not exists public.policy_acceptances (
  id bigserial primary key,
  user_id uuid not null references public.profiles on delete cascade,
  version int not null references public.policy_versions,
  accepted_at timestamptz not null default now(),
  user_agent text,
  snapshot jsonb,
  unique (user_id, version)
);

-- ---- recordings (files live in the private storage bucket 'recordings') ----
create table if not exists public.recordings (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles on delete cascade,
  kind text not null check (kind in ('screen','camera','evidence_screen','evidence_camera')),
  started_at timestamptz not null,
  ended_at timestamptz,
  path text not null unique,
  bytes bigint not null default 0,
  mime text,
  event_id bigint,
  note text,
  created_at timestamptz not null default now()
);
create index if not exists recordings_user_started on public.recordings (user_id, started_at);

-- ---- fine-grained activity record ----
create table if not exists public.telemetry (
  user_id uuid not null references public.profiles on delete cascade,
  bucket timestamptz not null,
  keys int not null default 0,
  clicks int not null default 0,
  moves int not null default 0,
  scrolls int not null default 0,
  change_pct real not null default 0,
  state text, attention text,
  camera boolean, sharing boolean, visible boolean, sys_idle boolean, online boolean, recording boolean,
  monitors int,
  primary key (user_id, bucket)
);

-- ---- manager audit trail ----
create table if not exists public.audit_log (
  id bigserial primary key,
  ts timestamptz not null default now(),
  actor uuid references public.profiles on delete set null,
  action text not null,
  target uuid,
  detail text
);

alter table public.policy_versions enable row level security;
alter table public.policy_acceptances enable row level security;
alter table public.recordings enable row level security;
alter table public.telemetry enable row level security;
alter table public.audit_log enable row level security;

drop policy if exists pv_read on public.policy_versions;
create policy pv_read on public.policy_versions for select to authenticated using (true);
drop policy if exists pa_read on public.policy_acceptances;
create policy pa_read on public.policy_acceptances for select to authenticated using (user_id = auth.uid() or public.is_manager());
drop policy if exists rec_mgr_read on public.recordings;
create policy rec_mgr_read on public.recordings for select to authenticated using (public.is_manager());
drop policy if exists rec_mgr_del on public.recordings;
create policy rec_mgr_del on public.recordings for delete to authenticated using (public.is_manager());
drop policy if exists tel_mgr_read on public.telemetry;
create policy tel_mgr_read on public.telemetry for select to authenticated using (public.is_manager());
drop policy if exists aud_mgr_read on public.audit_log;
create policy aud_mgr_read on public.audit_log for select to authenticated using (public.is_manager());

-- ---- policy v2 text (what employees must agree to) ----
insert into public.policy_versions (version, body, camera_addendum) values (2,
$p$WORK MONITORING POLICY (version 2)

Please read this before you start. You must agree to continue.

WHAT YOUR ACCOUNT RECORDS
{account}

WHAT IS LOGGED (all employees)
- Every action in this system with its exact time: login and logout, lunch and breaks, idle time, when screen sharing or the camera starts or stops, when the page is closed or refreshed, internet disconnections, screen lock, and the number of monitors connected.
- Keyboard and mouse activity in this page is counted every minute (how many, never which keys). If your browser allows it, computer-wide idle time is used as well. What you type is never recorded.

WHO CAN SEE IT
Only your manager. Recordings are stored privately and are deleted automatically after {retention} days. Attendance and activity logs are kept for payroll and records.

ALERTS
Your manager can receive instant alerts, for example when you stop sharing your screen, turn off the camera, close the page or lock the computer.

WHAT IS NOT RECORDED
Sound from your microphone, passwords or typed text, other devices, and anything outside the screen you share. {lunch} Recording stops when you log out.

YOUR AGREEMENT
By clicking "I agree" you confirm that you have read this policy and accept it. If you do not agree, do not continue: speak to your manager first.$p$,
$c$CAMERA (applies to your account)
- Your camera is shown live to your manager and {cam_rec}.
- This page analyses your camera image on your own computer to check whether you are in front of the camera and facing the screen, and whether the camera is covered, frozen, or shows another person. Your manager is alerted when you leave the picture or look away for more than a short time. Only alerts, timestamps and a few still pictures taken at those moments are sent and stored.
- Virtual cameras, filters, or a photo or video in place of the live camera are not allowed.$c$)
on conflict (version) do nothing;

-- ---- functions (all security definer, session-checked) ----
create or replace function public.rpc_accept_policy(p_version int, p_ua text default null, p_snapshot jsonb default null) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from profiles where id = auth.uid() and role = 'employee') then raise exception 'employees only'; end if;
  if not exists (select 1 from policy_versions where version = p_version) then raise exception 'unknown policy version'; end if;
  insert into policy_acceptances(user_id, version, user_agent, snapshot)
  values (auth.uid(), p_version, left(p_ua, 300), p_snapshot) on conflict (user_id, version) do nothing;
  insert into events(user_id, kind, detail) values (auth.uid(), 'policy_accepted', 'Policy v' || p_version);
end $$;

create or replace function public.rpc_attention(p_session uuid, p_state text, p_detail text default null, p_ago int default 0) returns bigint
language plpgsql security definer set search_path = public as $$
declare pr presence; d date := public.today_ist(); v_req boolean; secs int; v_end timestamptz; v_since timestamptz; eid bigint;
begin
  perform public.assert_session(p_session);
  if p_state not in ('ok','away','looking_away','unavailable') then raise exception 'bad state'; end if;
  select camera_required into v_req from profiles where id = auth.uid();
  if not coalesce(v_req, false) then return null; end if;
  select * into pr from presence where user_id = auth.uid();
  if pr.attention = p_state then return null; end if;
  if pr.attention in ('away','looking_away') and pr.attention_since is not null then
    v_end := case when pr.last_seen is not null and now() - pr.last_seen > interval '90 seconds' then pr.last_seen else now() end;
    secs := least(greatest(0, extract(epoch from v_end - pr.attention_since)::int), 4 * 3600);
    update attendance set distracted_seconds = distracted_seconds + secs where user_id = auth.uid() and work_date = d;
  end if;
  v_since := case when p_state in ('away','looking_away') then now() - make_interval(secs => greatest(0, least(coalesce(p_ago, 0), 3600))) end;
  update presence set attention = p_state, attention_since = v_since where user_id = auth.uid();
  insert into events(user_id, kind, detail) values (auth.uid(), 'attention_' || p_state, left(p_detail, 200)) returning id into eid;
  return eid;
end $$;

create or replace function public.rpc_flag(p_session uuid, p_kind text, p_detail text default null) returns bigint
language plpgsql security definer set search_path = public as $$
declare eid bigint;
begin
  perform public.assert_session(p_session);
  if p_kind not in ('camera_covered','camera_frozen','multiple_faces','virtual_camera','second_monitor','network_back','idle_detector_denied','screen_locked','screen_unlocked','recording_failed') then raise exception 'bad kind'; end if;
  insert into events(user_id, kind, detail) values (auth.uid(), p_kind, left(p_detail, 200)) returning id into eid;
  return eid;
end $$;

create or replace function public.rpc_telemetry(p_session uuid, p_rows jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare r jsonb; n int := 0;
begin
  perform public.assert_session(p_session);
  for r in select * from jsonb_array_elements(p_rows) loop
    n := n + 1; exit when n > 30;
    insert into telemetry(user_id, bucket, keys, clicks, moves, scrolls, change_pct, state, attention, camera, sharing, visible, sys_idle, online, recording, monitors)
    values (auth.uid(), (r->>'bucket')::timestamptz, coalesce((r->>'keys')::int, 0), coalesce((r->>'clicks')::int, 0), coalesce((r->>'moves')::int, 0), coalesce((r->>'scrolls')::int, 0),
            coalesce((r->>'change_pct')::real, 0), left(r->>'state', 20), left(r->>'attention', 20), (r->>'camera')::boolean, (r->>'sharing')::boolean, (r->>'visible')::boolean,
            (r->>'sys_idle')::boolean, (r->>'online')::boolean, (r->>'recording')::boolean, (r->>'monitors')::int)
    on conflict (user_id, bucket) do update set keys = excluded.keys, clicks = excluded.clicks, moves = excluded.moves, scrolls = excluded.scrolls,
      change_pct = excluded.change_pct, state = excluded.state, attention = excluded.attention, camera = excluded.camera, sharing = excluded.sharing,
      visible = excluded.visible, sys_idle = excluded.sys_idle, online = excluded.online, recording = excluded.recording, monitors = excluded.monitors;
  end loop;
end $$;

create or replace function public.rpc_add_recording(p_session uuid, p_kind text, p_started timestamptz, p_ended timestamptz, p_path text, p_bytes bigint, p_mime text default null, p_event_id bigint default null, p_note text default null) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform public.assert_session(p_session);
  if p_kind not in ('screen','camera','evidence_screen','evidence_camera') then raise exception 'bad kind'; end if;
  if split_part(p_path, '/', 1) <> auth.uid()::text then raise exception 'bad path'; end if;
  insert into recordings(user_id, kind, started_at, ended_at, path, bytes, mime, event_id, note)
  values (auth.uid(), p_kind, p_started, p_ended, p_path, greatest(coalesce(p_bytes, 0), 0), p_mime, p_event_id, left(p_note, 200))
  on conflict (path) do nothing;
end $$;

create or replace function public.rpc_audit(p_action text, p_target uuid default null, p_detail text default null) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_manager() then raise exception 'managers only'; end if;
  insert into audit_log(actor, action, target, detail) values (auth.uid(), left(p_action, 60), p_target, left(p_detail, 400));
end $$;

create or replace function public.rpc_set_employee_flags(p_user uuid, p_camera_required boolean, p_record_screen boolean, p_record_camera boolean, p_alert_popups boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_manager() then raise exception 'managers only'; end if;
  update profiles set camera_required = p_camera_required, record_screen = p_record_screen, record_camera = p_record_camera, alert_popups = p_alert_popups
  where id = p_user and role = 'employee';
  insert into audit_log(actor, action, target, detail)
  values (auth.uid(), 'employee_flags', p_user, format('camera_required=%s record_screen=%s record_camera=%s alert_popups=%s', p_camera_required, p_record_screen, p_record_camera, p_alert_popups));
end $$;

create or replace function public.rpc_storage_usage() returns jsonb
language sql stable security definer set search_path = public as $$
  select case when public.is_manager() then
    (select jsonb_build_object('total_bytes', coalesce(sum(bytes), 0), 'files', count(*), 'oldest', min(started_at),
       'by_kind', coalesce((select jsonb_object_agg(kind, b) from (select kind, sum(bytes) b from recordings group by kind) k), '{}'::jsonb)) from recordings)
  else null end
$$;

revoke execute on all functions in schema public from public, anon;
grant execute on all functions in schema public to authenticated;

-- ---- private storage bucket for recordings and evidence stills ----
insert into storage.buckets (id, name, public, file_size_limit) values ('recordings', 'recordings', false, 52428800) on conflict (id) do nothing;
drop policy if exists rec_upload on storage.objects;
create policy rec_upload on storage.objects for insert to authenticated
  with check (bucket_id = 'recordings' and (storage.foldername(name))[1] = auth.uid()::text);
drop policy if exists rec_manager_read on storage.objects;
create policy rec_manager_read on storage.objects for select to authenticated
  using (bucket_id = 'recordings' and public.is_manager());
drop policy if exists rec_manager_delete on storage.objects;
create policy rec_manager_delete on storage.objects for delete to authenticated
  using (bucket_id = 'recordings' and public.is_manager());

-- ---- defaults for the real employees: record screens; camera-required employees also get camera recording + pop-up alerts ----
update public.profiles set record_screen = true where role = 'employee' and not is_test;
update public.profiles set record_camera = camera_required, alert_popups = camera_required where role = 'employee' and not is_test;
