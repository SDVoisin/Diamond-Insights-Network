-- Diamond Insights messenger: database schema for the online version.
--
-- Target: Supabase (Postgres + Auth + Realtime). Every rule that matters
-- for safeguarding is enforced here, in the database, so no app bug or
-- modified client can get around it:
--   * Row-level security: people only read conversations they're in;
--     org admins read everything (oversight).
--   * Conversations can only be created through start_conversation(),
--     which applies the Rule of Two (guardians added automatically, two
--     adults whenever a minor is included).
--   * Messages can't be deleted or edited by anyone; senders can hide
--     their own message, which stays on record.
-- The same rules live in lab/js/messenger/policy.js for the app's UI.
--
-- Run once in the Supabase SQL editor. Then enable Realtime on
-- public.messages (Database → Replication) so new messages stream to
-- phones; Realtime applies the same RLS policies.

create extension if not exists pgcrypto;

-- ---------- people ----------
create table if not exists orgs (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  quiet_start smallint not null default 22,
  quiet_end smallint not null default 7,
  created_at timestamptz not null default now()
);

create table if not exists members (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references orgs(id) on delete cascade,
  user_id uuid unique,               -- auth.users.id once they accept the invite
  name text not null check (length(name) between 1 and 80),
  role text not null check (role in ('admin', 'coach', 'parent', 'player')),
  is_minor boolean not null default false,
  lab_player_id text,                -- links to the lab's player id (p-first-last)
  teams text[] not null default '{}',
  invited_email text,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  check (role = 'player' or not is_minor)
);
create index if not exists members_org on members(org_id);

create table if not exists guardianships (
  guardian_id uuid not null references members(id) on delete cascade,
  player_id uuid not null references members(id) on delete cascade,
  primary key (guardian_id, player_id)
);

-- ---------- conversations ----------
create table if not exists conversations (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references orgs(id) on delete cascade,
  kind text not null check (kind in ('announcement', 'group', 'direct')),
  title text not null default '' check (length(title) <= 80),
  team text not null default '',
  created_by uuid not null references members(id),
  created_at timestamptz not null default now()
);

create table if not exists participants (
  conversation_id uuid not null references conversations(id) on delete cascade,
  member_id uuid not null references members(id) on delete cascade,
  locked boolean not null default false,   -- guardian added by the Rule of Two
  last_read_at timestamptz,
  muted boolean not null default false,
  primary key (conversation_id, member_id)
);
create index if not exists participants_member on participants(member_id);

create table if not exists messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references conversations(id) on delete cascade,
  sender_id uuid references members(id),   -- null for system notes
  body text not null default '' check (length(body) <= 4000),
  attachment jsonb,                        -- {type:'player'|'session'|'clip', id, label}
  created_at timestamptz not null default now(),
  hidden_at timestamptz
);
create index if not exists messages_convo_time on messages(conversation_id, created_at desc);

-- ---------- helpers (security definer so policies don't recurse) ----------
create or replace function me() returns members
language sql stable security definer set search_path = public as $$
  select * from members where user_id = auth.uid() and active limit 1
$$;

create or replace function is_participant(c uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from participants p join members m on m.id = p.member_id
                 where p.conversation_id = c and m.user_id = auth.uid())
$$;

create or replace function is_org_admin(o uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from members where user_id = auth.uid() and org_id = o and role = 'admin' and active)
$$;

-- ---------- row-level security ----------
alter table orgs enable row level security;
alter table members enable row level security;
alter table guardianships enable row level security;
alter table conversations enable row level security;
alter table participants enable row level security;
alter table messages enable row level security;

drop policy if exists orgs_read on orgs;
create policy orgs_read on orgs for select using (id = (me()).org_id);

-- Everyone in the org sees the directory (names and roles); only admins change it.
drop policy if exists members_read on members;
create policy members_read on members for select using (org_id = (me()).org_id);
drop policy if exists members_admin on members;
create policy members_admin on members for all using (is_org_admin(org_id)) with check (is_org_admin(org_id));

drop policy if exists guardianships_read on guardianships;
create policy guardianships_read on guardianships for select
  using (exists (select 1 from members m where m.id = player_id and m.org_id = (me()).org_id));
drop policy if exists guardianships_admin on guardianships;
create policy guardianships_admin on guardianships for all
  using (exists (select 1 from members m where m.id = player_id and is_org_admin(m.org_id)))
  with check (exists (select 1 from members m where m.id = player_id and is_org_admin(m.org_id)));

-- Read: participants, plus org admins. No insert/update/delete policies, so
-- conversations and participants change only through the functions below.
drop policy if exists conversations_read on conversations;
create policy conversations_read on conversations for select
  using (is_participant(id) or is_org_admin(org_id));
drop policy if exists participants_read on participants;
create policy participants_read on participants for select
  using (is_participant(conversation_id)
         or exists (select 1 from conversations c where c.id = conversation_id and is_org_admin(c.org_id)));

drop policy if exists messages_read on messages;
create policy messages_read on messages for select
  using (
    (is_participant(conversation_id) and hidden_at is null)
    or exists (select 1 from conversations c where c.id = conversation_id and is_org_admin(c.org_id))
  );

-- Post: you must be a participant, posting as yourself; announcements are staff-only.
drop policy if exists messages_post on messages;
create policy messages_post on messages for insert
  with check (
    sender_id = (me()).id
    and hidden_at is null
    and is_participant(conversation_id)
    and (
      (select kind from conversations where id = conversation_id) <> 'announcement'
      or (me()).role in ('admin', 'coach')
    )
  );
-- No update or delete policies on messages: hiding goes through hide_message().

-- ---------- functions the app calls ----------

-- Start a conversation. Applies the same rules as policy.js planConversation:
--   who may start what, guardians added for every minor, two adults with a minor.
create or replace function start_conversation(p_kind text, p_title text, p_team text, p_member_ids uuid[])
returns uuid language plpgsql security definer set search_path = public as $$
declare
  creator members;
  picked members[];
  other members;
  convo_id uuid;
  all_ids uuid[];
  locked_ids uuid[];
  adults int;
  staff int;
  orphan_minors int;
  has_minor boolean;
  final_kind text := p_kind;
begin
  creator := me();
  if creator.id is null then raise exception 'Not signed in'; end if;
  if p_kind not in ('announcement', 'group', 'direct') then raise exception 'Unknown conversation type'; end if;

  select array_agg(m) into picked from members m
   where m.id = any(p_member_ids) and m.id <> creator.id and m.org_id = creator.org_id and m.active;
  if picked is null then raise exception 'Pick at least one person'; end if;
  if array_length(picked, 1) <> (select count(distinct x) from unnest(p_member_ids) x where x <> creator.id) then
    raise exception 'Some people are not in your organization';
  end if;

  if p_kind in ('announcement', 'group') and creator.role not in ('admin', 'coach') then
    raise exception 'Only coaches and admins can start group chats and announcements';
  end if;
  if p_kind = 'direct' then
    if array_length(picked, 1) <> 1 then raise exception 'A direct message goes to exactly one person'; end if;
    other := picked[1];
    if creator.role = 'player' and creator.is_minor then
      raise exception 'Players under 18 cannot start conversations';
    elsif creator.role = 'player' and other.role not in ('admin', 'coach') then
      raise exception 'Players can only message staff';
    elsif creator.role = 'parent' and other.role not in ('admin', 'coach') then
      raise exception 'Parents can message coaches and admins, not other families';
    end if;
  end if;

  all_ids := array_append(array(select (x).id from unnest(picked) x), creator.id);

  -- Rule of Two: add each minor's guardians.
  select coalesce(array_agg(distinct g.guardian_id), '{}') into locked_ids
    from guardianships g join members m on m.id = g.player_id
   where m.id = any(all_ids) and m.is_minor and not (g.guardian_id = any(all_ids));
  all_ids := all_ids || locked_ids;

  select bool_or(is_minor),
         count(*) filter (where not is_minor),
         count(*) filter (where role in ('admin', 'coach')),
         count(*) filter (where is_minor and not exists (select 1 from guardianships g where g.player_id = members.id))
    into has_minor, adults, staff, orphan_minors
    from members where id = any(all_ids);

  if has_minor then
    if adults < 2 then raise exception 'A conversation with a player under 18 needs at least two adults'; end if;
    if orphan_minors > 0 and staff < 2 then
      raise exception 'Add a second coach or admin, or add a guardian for every player under 18';
    end if;
  end if;
  if p_kind = 'direct' and array_length(all_ids, 1) > 2 then final_kind := 'group'; end if;

  insert into conversations (org_id, kind, title, team, created_by)
  values (creator.org_id, final_kind, case when p_kind = 'direct' then '' else coalesce(p_title, '') end, coalesce(p_team, ''), creator.id)
  returning id into convo_id;

  insert into participants (conversation_id, member_id, locked)
  select convo_id, x, x = any(locked_ids) from unnest(all_ids) x;

  if array_length(locked_ids, 1) > 0 then
    insert into messages (conversation_id, sender_id, body)
    select convo_id, null, string_agg(name, ', ') || ' added automatically (parent/guardian of a player under 18).'
      from members where id = any(locked_ids);
  end if;
  return convo_id;
end $$;

-- Hide your own message. It stays in the table for admins.
create or replace function hide_message(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  update messages set hidden_at = now() where id = p_id and sender_id = (me()).id and hidden_at is null;
  if not found then raise exception 'You can only remove your own messages'; end if;
end $$;

create or replace function mark_read(p_conversation uuid) returns void
language sql security definer set search_path = public as $$
  update participants set last_read_at = now()
   where conversation_id = p_conversation and member_id = (me()).id
$$;

-- Add someone to an existing group (staff only). Their guardians come too.
create or replace function add_participant(p_conversation uuid, p_member uuid) returns void
language plpgsql security definer set search_path = public as $$
declare actor members := me(); target members; c conversations;
begin
  select * into c from conversations where id = p_conversation;
  select * into target from members where id = p_member and org_id = actor.org_id;
  if c.id is null or target.id is null or c.org_id <> actor.org_id then raise exception 'Not found'; end if;
  if actor.role not in ('admin', 'coach') or not is_participant(c.id) then raise exception 'Only staff in this conversation can add people'; end if;
  if c.kind = 'direct' then raise exception 'Start a group to add more people'; end if;
  insert into participants (conversation_id, member_id) values (c.id, target.id) on conflict do nothing;
  if target.is_minor then
    insert into participants (conversation_id, member_id, locked)
    select c.id, g.guardian_id, true from guardianships g where g.player_id = target.id
    on conflict (conversation_id, member_id) do update set locked = true;
    if not exists (select 1 from guardianships where player_id = target.id)
       and (select count(*) from participants p join members m on m.id = p.member_id
             where p.conversation_id = c.id and m.role in ('admin', 'coach')) < 2 then
      raise exception 'Add a second coach or admin first: % has no guardian on file', target.name;
    end if;
  end if;
end $$;

-- Remove someone (staff only). Guardians of a minor in the chat stay.
create or replace function remove_participant(p_conversation uuid, p_member uuid) returns void
language plpgsql security definer set search_path = public as $$
declare actor members := me(); c conversations;
begin
  select * into c from conversations where id = p_conversation;
  if c.id is null or actor.role not in ('admin', 'coach') or not is_participant(c.id) then raise exception 'Not allowed'; end if;
  if p_member = c.created_by then raise exception 'The person who started it cannot be removed'; end if;
  if exists (select 1 from guardianships g join participants p on p.member_id = g.player_id and p.conversation_id = c.id
             where g.guardian_id = p_member) then
    raise exception 'A parent or guardian stays while their player is in the conversation';
  end if;
  delete from participants where conversation_id = c.id and member_id = p_member;
end $$;

-- Unread counts for the inbox in one round trip.
create or replace function my_inbox()
returns table (conversation_id uuid, kind text, title text, last_at timestamptz, last_body text, unread bigint)
language sql stable security definer set search_path = public as $$
  select c.id, c.kind, c.title, lm.created_at, lm.body,
         (select count(*) from messages m where m.conversation_id = c.id and m.hidden_at is null
            and m.sender_id is not null and m.sender_id <> (me()).id
            and m.created_at > coalesce(p.last_read_at, '-infinity'))
    from participants p
    join conversations c on c.id = p.conversation_id
    left join lateral (select created_at, body from messages m where m.conversation_id = c.id and m.hidden_at is null
                       order by created_at desc limit 1) lm on true
   where p.member_id = (me()).id
   order by coalesce(lm.created_at, c.created_at) desc
$$;

revoke all on function start_conversation, hide_message, mark_read, add_participant, remove_participant, my_inbox from public;
grant execute on function start_conversation, hide_message, mark_read, add_participant, remove_participant, my_inbox to authenticated;
