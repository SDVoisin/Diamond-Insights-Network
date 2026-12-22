// Local messenger backend for the prototype.
//
// Stores people, conversations and messages in this browser (IndexedDB,
// database "di-messenger", separate from the lab's data) and uses a
// BroadcastChannel so two tabs on the same computer see each other's
// messages live. Open the lab in two tabs, sign in as a coach in one and a
// parent in the other, and it behaves like the real thing.
//
// The production backend (supabase/messenger.sql) has the same shape; a
// remote adapter only needs to implement the methods exported here.

import { planConversation, canPost, canRead } from './policy.js';

const DB_NAME = 'di-messenger';
const DB_VERSION = 1;
const STORES = { members: 'id', conversations: 'id', messages: 'id', reads: 'key' };

let dbp = null;
function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const d = req.result;
      for (const [name, keyPath] of Object.entries(STORES)) {
        if (!d.objectStoreNames.contains(name)) {
          const os = d.createObjectStore(name, { keyPath });
          if (name === 'messages') os.createIndex('convo', 'conversationId');
        }
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

async function tx(store, mode, fn) {
  const d = await open();
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const os = t.objectStore(store);
    let out;
    Promise.resolve(fn(os)).then((v) => { out = v; });
    t.oncomplete = () => resolve(out);
    t.onerror = () => reject(t.error);
  });
}
const reqP = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const all = (store) => tx(store, 'readonly', (os) => reqP(os.getAll()));
const put = (store, v) => tx(store, 'readwrite', (os) => { os.put(v); });
const putMany = (store, vs) => tx(store, 'readwrite', (os) => { vs.forEach((v) => os.put(v)); });

// ---------- live updates across tabs ----------
const listeners = new Set();
let channel = null;
try {
  channel = new BroadcastChannel('di-messenger');
  channel.onmessage = (e) => listeners.forEach((fn) => fn(e.data));
} catch { /* BroadcastChannel unavailable: same-tab updates still work */ }
function changed(evt) {
  listeners.forEach((fn) => fn(evt));
  try { channel?.postMessage(evt); } catch { /* ignore */ }
}
export function onChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

const uid = (p) => `${p}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

// ---------- people ----------
export const members = () => all('members');
export async function saveMember(m) {
  await put('members', { ...m, id: m.id || uid('m') });
  changed({ type: 'members' });
}

// ---------- conversations ----------
export async function conversationsFor(member) {
  const [convos, msgs, reads] = await Promise.all([all('conversations'), all('messages'), all('reads')]);
  const readAt = new Map(reads.filter((r) => r.memberId === member.id).map((r) => [r.conversationId, r.at]));
  const byConvo = new Map();
  for (const m of msgs) {
    if (!byConvo.has(m.conversationId)) byConvo.set(m.conversationId, []);
    byConvo.get(m.conversationId).push(m);
  }
  return convos.filter((c) => canRead(member, c)).map((c) => {
    const list = (byConvo.get(c.id) || []).sort((a, b) => a.at.localeCompare(b.at));
    const last = list[list.length - 1];
    const seen = readAt.get(c.id) || '';
    const unread = c.participantIds.includes(member.id)
      ? list.filter((m) => m.at > seen && !m.system && m.senderId !== member.id && !m.hiddenAt).length : 0;
    return { ...c, last, unread, oversight: !c.participantIds.includes(member.id) };
  }).sort((a, b) => (b.last?.at || b.createdAt).localeCompare(a.last?.at || a.createdAt));
}

export async function startConversation({ creator, kind, title, picked, teamId }) {
  const everyone = await members();
  const plan = planConversation({ creator, kind, picked, members: everyone });
  if (!plan.ok) throw new Error(plan.errors.join(' '));
  const convo = {
    id: uid('c'),
    kind: plan.kind,
    title: title || '',
    teamId: teamId || '',
    createdBy: creator.id,
    createdAt: new Date().toISOString(),
    participantIds: plan.participants.map((m) => m.id),
    lockedIds: plan.added.map((m) => m.id),
  };
  await put('conversations', convo);
  if (plan.added.length) {
    await addSystem(convo.id, `${plan.added.map((m) => m.name).join(', ')} added automatically (parent/guardian of a player under 18).`);
  }
  changed({ type: 'conversations', id: convo.id });
  return convo;
}

async function addSystem(conversationId, body) {
  await put('messages', { id: uid('s'), conversationId, senderId: '', system: true, body, at: new Date().toISOString() });
}

// ---------- messages ----------
export async function messages(conversationId) {
  const list = await tx('messages', 'readonly', (os) => reqP(os.index('convo').getAll(conversationId)));
  return list.sort((a, b) => a.at.localeCompare(b.at));
}

export async function send({ convo, sender, body, attachment }) {
  if (!canPost(sender, convo)) throw new Error('You cannot post in this conversation.');
  const text = String(body || '').trim();
  if (!text && !attachment) return null;
  if (text.length > 4000) throw new Error('Messages are limited to 4,000 characters.');
  const msg = { id: uid('msg'), conversationId: convo.id, senderId: sender.id, body: text, attachment: attachment || null, at: new Date().toISOString() };
  await put('messages', msg);
  await markRead(convo.id, sender.id);
  changed({ type: 'message', conversationId: convo.id, id: msg.id });
  return msg;
}

// Messages are never erased: "remove" hides it from the conversation and
// leaves it on record for admins (Rule of Two: communication is logged).
export async function hide(msg, member) {
  if (msg.senderId !== member.id) throw new Error('You can only remove your own messages.');
  await put('messages', { ...msg, hiddenAt: new Date().toISOString() });
  changed({ type: 'message', conversationId: msg.conversationId, id: msg.id });
}

export async function markRead(conversationId, memberId) {
  await put('reads', { key: `${conversationId}|${memberId}`, conversationId, memberId, at: new Date().toISOString() });
  changed({ type: 'read', conversationId });
}

export async function readsFor(conversationId) {
  return (await all('reads')).filter((r) => r.conversationId === conversationId);
}

// ---------- demo ----------
export async function reset() {
  const d = await open();
  await new Promise((resolve, reject) => {
    const t = d.transaction(Object.keys(STORES), 'readwrite');
    Object.keys(STORES).forEach((s) => t.objectStore(s).clear());
    t.oncomplete = resolve;
    t.onerror = () => reject(t.error);
  });
  changed({ type: 'reset' });
}

// Demo people. Uses the lab's roster when there is one so names line up
// with the player pages, otherwise a small made-up team.
export async function seed(labPlayers = []) {
  await reset();
  const roster = labPlayers.filter((p) => !p.nonPlayer && !p.archived).slice(0, 8);
  const names = roster.length ? roster.map((p) => ({ name: p.name, labId: p.id }))
    : ['Liam Tremblay', 'Noah Gagnon', 'Ethan Roy', 'Owen MacDonald', 'Lucas Wong', 'Arjun Singh'].map((name) => ({ name, labId: '' }));
  const staff = [
    { id: 'm-admin', name: 'Jordan Reid', role: 'admin', teams: ['17U', '15U'] },
    { id: 'm-coach1', name: 'Coach Dana Price', role: 'coach', teams: ['17U'] },
    { id: 'm-coach2', name: 'Coach Sam Okafor', role: 'coach', teams: ['17U', '15U'] },
  ];
  const players = names.map((p, i) => ({
    id: `m-pl${i}`, name: p.name, role: 'player', labId: p.labId,
    teams: [i < 4 ? '17U' : '15U'], minor: i !== 0, // first player is 18+
  }));
  const parents = players.filter((p) => p.minor).map((p, i) => ({
    id: `m-pa${i}`, name: `${['Karen', 'Marc', 'Priya', 'Steve', 'Mei', 'Anil', 'Julie'][i % 7]} ${p.name.split(' ').slice(-1)[0]}`,
    role: 'parent', childIds: [p.id], teams: p.teams,
  }));
  // One minor with no guardian on file, to show that rule.
  if (parents.length > 2) parents.pop();
  await putMany('members', [...staff, ...players, ...parents]);

  const everyone = [...staff, ...players, ...parents];
  const get = (id) => everyone.find((m) => m.id === id);
  const team17 = everyone.filter((m) => m.teams?.includes('17U') && m.role !== 'admin');
  const ann = await startConversation({ creator: get('m-coach1'), kind: 'announcement', title: '17U team announcements', teamId: '17U', picked: team17 });
  await send({ convo: ann, sender: get('m-coach1'), body: 'Bullpens move to 4:30 on Thursday. Bring your Trackman goals sheet. Parents, pickup is at 6:15.' });

  const minor = players[1];
  const dm = await startConversation({ creator: get('m-coach2'), kind: 'direct', picked: [minor] });
  await send({ convo: dm, sender: get('m-coach2'), body: `Great pen today, ${minor.name.split(' ')[0]}. Your slider spin efficiency went up again. Check the Pitching Lab before Thursday.`, attachment: minor.labId ? { type: 'player', id: minor.labId, label: `${minor.name} · player page` } : null });
  const parent = parents.find((p) => p.childIds.includes(minor.id));
  if (parent) await send({ convo: dm, sender: parent, body: 'Thanks coach! Should he ice after throwing today?' });
}
