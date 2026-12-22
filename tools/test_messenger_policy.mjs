// Checks the messaging safeguard rules. Run: node tools/test_messenger_policy.mjs
// supabase/test_messenger.sql runs the same scenarios against the database.
import assert from 'node:assert/strict';
import { planConversation, canPost, canRead, canRemove, inQuietHours } from '../lab/js/messenger/policy.js';

const coach = { id: 'c1', name: 'Coach A', role: 'coach' };
const coach2 = { id: 'c2', name: 'Coach B', role: 'coach' };
const admin = { id: 'a1', name: 'Admin', role: 'admin' };
const minor = { id: 'p1', name: 'Minor One', role: 'player', minor: true };
const orphan = { id: 'p2', name: 'No Guardian', role: 'player', minor: true };
const adultPl = { id: 'p3', name: 'Adult Player', role: 'player', minor: false };
const parent = { id: 'g1', name: 'Parent One', role: 'parent', childIds: ['p1'] };
const parent2 = { id: 'g2', name: 'Parent Two', role: 'parent', childIds: [] };
const members = [coach, coach2, admin, minor, orphan, adultPl, parent, parent2];
const plan = (creator, kind, picked) => planConversation({ creator, kind, picked, members });
let n = 0;
const t = (name, fn) => { fn(); n++; console.log('ok', name); };

t('coach DM to minor adds guardian and becomes a group', () => {
  const r = plan(coach, 'direct', [minor]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.added.map((m) => m.id), ['g1']);
  assert.equal(r.kind, 'group');
});
t('coach DM to minor with no guardian is blocked', () => {
  const r = plan(coach, 'direct', [orphan]);
  assert.equal(r.ok, false);
});
t('group with minor without guardian is fine with a second coach', () => {
  assert.equal(plan(coach, 'group', [orphan, coach2]).ok, true);
});
t('coach DM to adult player stays direct', () => {
  const r = plan(coach, 'direct', [adultPl]);
  assert.equal(r.ok, true);
  assert.equal(r.kind, 'direct');
});
t('minor cannot start a conversation', () => {
  assert.equal(plan(minor, 'direct', [coach]).ok, false);
});
t('adult player can DM staff but not other players', () => {
  assert.equal(plan(adultPl, 'direct', [coach]).ok, true);
  assert.equal(plan(adultPl, 'direct', [minor]).ok, false);
});
t('parent can DM coach, not another parent', () => {
  assert.equal(plan(parent, 'direct', [coach]).ok, true);
  assert.equal(plan(parent, 'direct', [parent2]).ok, false);
});
t('parents cannot start groups or announcements', () => {
  assert.equal(plan(parent, 'group', [coach, coach2]).ok, false);
  assert.equal(plan(parent, 'announcement', [coach]).ok, false);
});
t('only staff post in announcements', () => {
  const convo = { kind: 'announcement', participantIds: ['c1', 'p1', 'g1'] };
  assert.equal(canPost(coach, convo), true);
  assert.equal(canPost(parent, convo), false);
  assert.equal(canPost(coach2, convo), false); // not a participant
});
t('admins can read everything, others only their own', () => {
  const convo = { kind: 'group', participantIds: ['c1', 'p1', 'g1'] };
  assert.equal(canRead(admin, convo), true);
  assert.equal(canRead(parent2, convo), false);
});
t('guardian of a minor in the chat cannot be removed', () => {
  const convo = { createdBy: 'c1', participantIds: ['c1', 'p1', 'g1', 'c2'] };
  assert.equal(canRemove(coach, convo, parent, members), false);
  assert.equal(canRemove(coach, convo, coach2, members), true);
});
t('quiet hours wrap midnight', () => {
  const at = (hr) => new Date(2026, 0, 1, hr, 30);
  assert.equal(inQuietHours(at(23)), true);
  assert.equal(inQuietHours(at(3)), true);
  assert.equal(inQuietHours(at(7)), false);
  assert.equal(inQuietHours(at(15)), false);
});
console.log(`\n${n} checks passed`);
