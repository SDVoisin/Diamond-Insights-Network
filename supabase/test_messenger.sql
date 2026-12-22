-- Safeguard tests for messenger.sql on a plain local Postgres (not Supabase).
-- Creates a stand-in for Supabase's auth.uid() and the "authenticated"
-- role, grants table access the way Supabase does by default, so row-level
-- security is the only thing stopping a request, then runs each scenario as
-- a different person.
--
--   createdb msgtest && psql -v ON_ERROR_STOP=1 -d msgtest -f supabase/test_messenger.sql
--
-- Every scenario prints "ok …"; any failure stops the run with an error.

\set QUIET on
set client_min_messages = notice;

-- ---------- Supabase stand-ins ----------
create schema if not exists auth;
create or replace function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;
do $$ begin create role authenticated nologin; exception when duplicate_object then null; end $$;

set client_min_messages = warning;
\ir messenger.sql
set client_min_messages = notice;

grant usage on schema public, auth to authenticated;
grant select, insert, update, delete on all tables in schema public to authenticated;
grant execute on function auth.uid() to authenticated;

-- ---------- people ----------
-- user_id = id to keep the test readable.
insert into orgs (id, name) values
  ('00000000-0000-0000-0000-0000000000aa', 'Test Org'),
  ('00000000-0000-0000-0000-0000000000bb', 'Other Org');
insert into members (id, user_id, org_id, name, role, is_minor) values
  ('00000000-0000-0000-0000-00000000a001', '00000000-0000-0000-0000-00000000a001', '00000000-0000-0000-0000-0000000000aa', 'Admin', 'admin', false),
  ('00000000-0000-0000-0000-00000000c001', '00000000-0000-0000-0000-00000000c001', '00000000-0000-0000-0000-0000000000aa', 'Coach One', 'coach', false),
  ('00000000-0000-0000-0000-00000000c002', '00000000-0000-0000-0000-00000000c002', '00000000-0000-0000-0000-0000000000aa', 'Coach Two', 'coach', false),
  ('00000000-0000-0000-0000-00000000b001', '00000000-0000-0000-0000-00000000b001', '00000000-0000-0000-0000-0000000000aa', 'Minor One', 'player', true),
  ('00000000-0000-0000-0000-00000000b002', '00000000-0000-0000-0000-00000000b002', '00000000-0000-0000-0000-0000000000aa', 'No Guardian', 'player', true),
  ('00000000-0000-0000-0000-00000000b003', '00000000-0000-0000-0000-00000000b003', '00000000-0000-0000-0000-0000000000aa', 'Adult Player', 'player', false),
  ('00000000-0000-0000-0000-00000000d001', '00000000-0000-0000-0000-00000000d001', '00000000-0000-0000-0000-0000000000aa', 'Parent One', 'parent', false),
  ('00000000-0000-0000-0000-00000000d002', '00000000-0000-0000-0000-00000000d002', '00000000-0000-0000-0000-0000000000aa', 'Parent Two', 'parent', false),
  ('00000000-0000-0000-0000-00000000e001', '00000000-0000-0000-0000-00000000e001', '00000000-0000-0000-0000-0000000000bb', 'Outsider Coach', 'coach', false);
insert into guardianships values ('00000000-0000-0000-0000-00000000d001', '00000000-0000-0000-0000-00000000b001');

-- Act as someone for the rest of the transaction.
create or replace function pg_temp.act(who text) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', case who
    when 'admin' then '00000000-0000-0000-0000-00000000a001'
    when 'coach1' then '00000000-0000-0000-0000-00000000c001'
    when 'coach2' then '00000000-0000-0000-0000-00000000c002'
    when 'minor' then '00000000-0000-0000-0000-00000000b001'
    when 'orphan' then '00000000-0000-0000-0000-00000000b002'
    when 'adult' then '00000000-0000-0000-0000-00000000b003'
    when 'parent1' then '00000000-0000-0000-0000-00000000d001'
    when 'parent2' then '00000000-0000-0000-0000-00000000d002'
    when 'outsider' then '00000000-0000-0000-0000-00000000e001' end, false);
end $$;
grant execute on function pg_temp.act(text) to authenticated;

set role authenticated;

-- 1. Coach "DMs" a minor: guardian is added and locked, it becomes a group.
select pg_temp.act('coach1');
do $$ declare c uuid; begin
  c := start_conversation('direct', '', '', array['00000000-0000-0000-0000-00000000b001']::uuid[]);
  perform set_config('test.dm', c::text, false);
  assert (select count(*) from participants where conversation_id = c) = 3, 'expected coach, minor and guardian';
  assert (select locked from participants where conversation_id = c and member_id = '00000000-0000-0000-0000-00000000d001'), 'guardian should be locked';
  assert (select kind from conversations where id = c) = 'group', 'should become a group';
  assert (select count(*) from messages where conversation_id = c and sender_id is null) = 1, 'system note expected';
  insert into messages (conversation_id, sender_id, body) values (c, '00000000-0000-0000-0000-00000000c001', 'Great pen today.');
  raise notice 'ok 1  coach to minor adds the guardian, locked, as a group';
end $$;

-- Expect an error from a statement run as the current person.
create or replace function pg_temp.blocked(label text, stmt text) returns void language plpgsql as $$
begin
  execute stmt;
  raise exception 'FAIL: % was allowed', label using errcode = 'P0099';
exception
  when sqlstate 'P0099' then raise;
  when others then raise notice 'ok    %  (%)', label, sqlerrm;
end $$;
grant execute on function pg_temp.blocked(text, text) to authenticated;

-- 2-7. Who may start what.
select pg_temp.blocked('2  coach alone with a minor who has no guardian',
  $q$select start_conversation('direct', '', '', array['00000000-0000-0000-0000-00000000b002']::uuid[])$q$);
do $$ begin
  perform start_conversation('group', 'Bullpen group', '17U', array['00000000-0000-0000-0000-00000000b002', '00000000-0000-0000-0000-00000000c002']::uuid[]);
  raise notice 'ok 3  minor with no guardian is allowed with a second coach';
end $$;
select pg_temp.act('minor');
select pg_temp.blocked('4  minor starts a conversation',
  $q$select start_conversation('direct', '', '', array['00000000-0000-0000-0000-00000000c001']::uuid[])$q$);
select pg_temp.act('parent1');
select pg_temp.blocked('5  parent messages another family',
  $q$select start_conversation('direct', '', '', array['00000000-0000-0000-0000-00000000d002']::uuid[])$q$);
select pg_temp.blocked('6  parent starts an announcement',
  $q$select start_conversation('announcement', 'x', '', array['00000000-0000-0000-0000-00000000c001']::uuid[])$q$);
do $$ begin
  perform start_conversation('direct', '', '', array['00000000-0000-0000-0000-00000000c001']::uuid[]);
  raise notice 'ok 7  parent messages a coach';
end $$;
select pg_temp.act('coach1');
select pg_temp.blocked('7b coach adds someone from another org',
  $q$select start_conversation('group', 'x', '', array['00000000-0000-0000-0000-00000000e001', '00000000-0000-0000-0000-00000000c002']::uuid[])$q$);

-- 8. Announcements: staff post, parents can't.
do $$ declare c uuid; begin
  c := start_conversation('announcement', '17U', '17U', array['00000000-0000-0000-0000-00000000b001', '00000000-0000-0000-0000-00000000b003', '00000000-0000-0000-0000-00000000c002']::uuid[]);
  perform set_config('test.ann', c::text, false);
  insert into messages (conversation_id, sender_id, body) values (c, '00000000-0000-0000-0000-00000000c001', 'Practice moved to 4:30.');
  raise notice 'ok 8  coach posts an announcement';
end $$;
select pg_temp.act('parent1');
select pg_temp.blocked('8b parent posts in an announcement',
  format($q$insert into messages (conversation_id, sender_id, body) values (%L, '00000000-0000-0000-0000-00000000d001', 'hi')$q$, current_setting('test.ann')));

-- 9. Impersonation and direct table writes.
select pg_temp.blocked('9  parent posts as the coach',
  format($q$insert into messages (conversation_id, sender_id, body) values (%L, '00000000-0000-0000-0000-00000000c001', 'spoof')$q$, current_setting('test.dm')));
select pg_temp.blocked('9b creating a conversation directly in the table',
  $q$insert into conversations (org_id, kind, created_by) values ('00000000-0000-0000-0000-0000000000aa', 'direct', '00000000-0000-0000-0000-00000000d001')$q$);
select pg_temp.blocked('9c adding yourself to a conversation directly',
  format($q$insert into participants (conversation_id, member_id) values (%L, '00000000-0000-0000-0000-00000000d002')$q$, current_setting('test.dm')));

-- 10. Reading: only participants, plus admins. Nothing across orgs.
select pg_temp.act('parent2');
do $$ begin
  assert (select count(*) from conversations where id = current_setting('test.dm')::uuid) = 0, 'parent2 must not see it';
  assert (select count(*) from messages where conversation_id = current_setting('test.dm')::uuid) = 0, 'parent2 must not see messages';
  raise notice 'ok 10 another parent cannot read the conversation';
end $$;
select pg_temp.act('outsider');
do $$ begin
  assert (select count(*) from members where org_id = '00000000-0000-0000-0000-0000000000aa') = 0, 'outsider sees no directory';
  assert (select count(*) from conversations) = 0, 'outsider sees no conversations';
  raise notice 'ok 10b another organization sees nothing';
end $$;
select pg_temp.act('admin');
do $$ begin
  assert (select count(*) from conversations) >= 4, 'admin sees every conversation';
  raise notice 'ok 10c admin can read every conversation (oversight)';
end $$;

-- 11. Nothing is erased; hiding keeps it on record.
select pg_temp.act('coach1');
do $$ declare n int; begin
  delete from messages where conversation_id = current_setting('test.dm')::uuid;
  get diagnostics n = row_count; assert n = 0, 'delete must do nothing';
  update messages set body = 'edited' where conversation_id = current_setting('test.dm')::uuid;
  get diagnostics n = row_count; assert n = 0, 'edit must do nothing';
  raise notice 'ok 11 messages cannot be deleted or edited';
end $$;
select pg_temp.act('parent1');
do $$ declare m uuid; begin
  insert into messages (conversation_id, sender_id, body) values (current_setting('test.dm')::uuid, '00000000-0000-0000-0000-00000000d001', 'oops') returning id into m;
  perform set_config('test.msg', m::text, false);
  perform hide_message(m);
  raise notice 'ok 11b parent hides their own message';
end $$;
select pg_temp.act('minor');
do $$ begin
  assert (select count(*) from messages where id = current_setting('test.msg')::uuid) = 0, 'hidden message is hidden from participants';
  raise notice 'ok 11c hidden message no longer shows for the player';
end $$;
select pg_temp.blocked('11d hiding someone else''s message', format('select hide_message(%L)', current_setting('test.msg')));
select pg_temp.act('admin');
do $$ begin
  assert (select count(*) from messages where id = current_setting('test.msg')::uuid and hidden_at is not null) = 1, 'admin still sees it';
  raise notice 'ok 11e admin still sees the hidden message on record';
end $$;

-- 12. Guardians stay while their player is in the conversation.
select pg_temp.act('coach1');
select pg_temp.blocked('12 removing the guardian',
  format($q$select remove_participant(%L, '00000000-0000-0000-0000-00000000d001')$q$, current_setting('test.dm')));

-- 13. Unread counts.
select pg_temp.act('minor');
do $$ declare u bigint; begin
  select unread into u from my_inbox() where conversation_id = current_setting('test.dm')::uuid;
  assert u = 1, format('minor should have 1 unread (coach message), got %s', u);
  perform mark_read(current_setting('test.dm')::uuid);
  select unread into u from my_inbox() where conversation_id = current_setting('test.dm')::uuid;
  assert u = 0, 'read after mark_read';
  raise notice 'ok 13 unread count and mark_read';
end $$;

reset role;
\echo 'All messenger safeguard checks passed.'
