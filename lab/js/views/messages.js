// Messages: coach / parent / player messaging prototype.
//
// Runs on the local backend (js/messenger/local.js). "Viewing as" stands in
// for signing in; it is remembered per browser tab, so two tabs can be two
// different people talking to each other live.

import { h, clear, select, toast, card, table, empty, confirmDialog } from '../util.js';
import { state } from '../store.js';
import { pageHeader } from '../app.js';
import * as backend from '../messenger/local.js';
import { ROLES, KINDS, planConversation, canPost, isStaff, inQuietHours, QUIET, guardiansOf } from '../messenger/policy.js';

const ui = { tab: 'inbox', openId: '', draft: '', attachment: null };
let unsubscribe = null;

const AS_KEY = 'di-msg-as';
function getAs() { try { return sessionStorage.getItem(AS_KEY) || ''; } catch { return ''; } }
function setAs(id) { try { sessionStorage.setItem(AS_KEY, id); } catch { /* ignore */ } }

const time = (iso) => {
  const d = new Date(iso);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
};
const initials = (name) => name.replace(/^Coach\s+/, '').split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase();
const roleLabel = (m) => (m.role === 'player' ? (m.minor ? 'Player (U18)' : 'Player (18+)') : ROLES[m.role]);

export default function messages(root, { rerender }) {
  const host = h('div', { class: 'msg-page' });
  root.appendChild(host);
  if (unsubscribe) unsubscribe();
  // Re-draw when anything changes here or in another tab; stop once the
  // page has been navigated away from.
  let timer = 0;
  unsubscribe = backend.onChange(() => {
    if (!host.isConnected) { unsubscribe?.(); unsubscribe = null; return; }
    clearTimeout(timer);
    timer = setTimeout(() => draw(host, rerender), 60);
  });
  draw(host, rerender);
}

// Draws are async and can overlap (live updates arrive in bursts), so each
// one builds off-screen and only the latest is swapped in.
let gen = 0;
async function draw(host, rerender) {
  const mine = ++gen;
  const box = host.querySelector('textarea.msg-input');
  if (box) ui.draft = box.value;
  const hadFocus = box && document.activeElement === box;
  const scroller = host.querySelector('.msg-thread-body');
  const atBottom = !scroller || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40;
  const listScroll = host.querySelector('.msg-list')?.scrollTop || 0;

  const out = h('div');
  await build(out, host, rerender);
  if (mine !== gen) return;
  clear(host);
  while (out.firstChild) host.appendChild(out.firstChild);

  const sc = host.querySelector('.msg-thread-body');
  if (sc) sc.scrollTop = atBottom ? sc.scrollHeight : scroller?.scrollTop || 0;
  const list = host.querySelector('.msg-list');
  if (list) list.scrollTop = listScroll;
  const nb = host.querySelector('textarea.msg-input');
  if (nb && hadFocus) { nb.focus(); nb.setSelectionRange(nb.value.length, nb.value.length); }
}

async function build(out, host, rerender) {
  const people = await backend.members();
  const me = people.find((m) => m.id === getAs()) || people.find((m) => m.role === 'coach') || people[0];
  if (me && me.id !== getAs()) setAs(me.id);

  out.appendChild(pageHeader('Messages', 'Coaches, parents and players · prototype, stored on this computer',
    people.length ? h('div', { class: 'btn-row' },
      h('label', { class: 'field msg-as' }, h('span', null, 'Viewing as'),
        select(groupedOptions(people), me?.id, (v) => { setAs(v); ui.openId = ''; ui.draft = ''; ui.attachment = null; draw(host, rerender); })),
      isStaff(me) || me?.role === 'parent' || (me?.role === 'player' && !me.minor)
        ? h('button', { class: 'btn btn-primary', type: 'button', onclick: () => newConversation(me, people, host, rerender) }, '+ New message') : null) : null));

  if (!people.length) {
    out.appendChild(card('Try the messenger',
      h('p', null, 'This is a working prototype of in-app messaging between coaches, parents and players, with Rule of Two safeguards built in. Load the demo people to try it. Then open this page in a second browser tab, switch "Viewing as" to a parent there, and message back and forth.'),
      h('div', { class: 'btn-row' },
        h('button', { class: 'btn btn-primary', type: 'button', onclick: async () => { await backend.seed(state.players); toast('Demo people loaded'); } }, 'Load demo people'),
        h('button', { class: 'btn', type: 'button', onclick: () => { ui.tab = 'people'; draw(host, rerender); } }, 'Add people myself'))));
  }

  const tabs = [['inbox', 'Inbox'], ['people', 'People'], ['rules', 'Safeguards']];
  out.appendChild(h('div', { class: 'tabs', role: 'tablist' }, tabs.map(([k, label]) =>
    h('button', { class: 'tab', role: 'tab', type: 'button', 'aria-selected': String(ui.tab === k), onclick: () => { ui.tab = k; draw(host, rerender); } }, label))));

  if (ui.tab === 'people') return peopleTab(out, people, me, host, rerender);
  if (ui.tab === 'rules') return rulesTab(out);
  if (!people.length) return;
  await inbox(out, people, me, host, rerender);
}

function groupedOptions(people) {
  const order = ['admin', 'coach', 'parent', 'player'];
  return [...people].sort((a, b) => order.indexOf(a.role) - order.indexOf(b.role) || a.name.localeCompare(b.name))
    .map((m) => [m.id, `${m.name} — ${roleLabel(m)}`]);
}

// ---------- inbox ----------
async function inbox(out, people, me, host, rerender) {
  const byId = new Map(people.map((m) => [m.id, m]));
  const convos = await backend.conversationsFor(me);
  if (ui.openId && !convos.some((c) => c.id === ui.openId)) ui.openId = '';
  const wide = window.matchMedia('(min-width: 861px)').matches;
  if (!ui.openId && wide && convos.length) ui.openId = convos[0].id;

  const shell = h('div', { class: 'msg-shell' + (ui.openId ? ' has-open' : '') });
  out.appendChild(shell);

  const list = h('div', { class: 'msg-list', role: 'list' });
  shell.appendChild(list);
  if (!convos.length) list.appendChild(empty('No conversations yet.'));
  for (const c of convos) {
    const others = c.participantIds.filter((id) => id !== me.id).map((id) => byId.get(id)).filter(Boolean);
    const title = convoTitle(c, me, byId);
    const lastSender = c.last && byId.get(c.last.senderId);
    const preview = !c.last ? 'No messages yet' : c.last.hiddenAt ? 'Message removed'
      : `${c.last.system ? '' : (c.last.senderId === me.id ? 'You' : lastSender?.name.replace(/^Coach\s+/, '').split(' ')[0] || '') + ': '}${c.last.body || c.last.attachment?.label || ''}`;
    list.appendChild(h('button', {
      class: 'msg-row' + (c.id === ui.openId ? ' active' : '') + (c.unread ? ' unread' : ''), type: 'button', role: 'listitem',
      onclick: () => { ui.openId = c.id; ui.draft = ''; ui.attachment = null; draw(host, rerender); },
    },
    h('span', { class: 'msg-avatar ' + (c.kind === 'direct' ? '' : 'group') }, c.kind === 'announcement' ? '📣' : c.kind === 'group' ? String(c.participantIds.length) : initials(others[0]?.name || '?')),
    h('span', { class: 'msg-row-main' },
      h('span', { class: 'msg-row-top' }, h('b', null, title), c.last ? h('span', { class: 'muted' }, time(c.last.at)) : null),
      h('span', { class: 'msg-row-preview' }, preview),
      c.oversight ? h('span', { class: 'badge' }, 'Admin view') : null),
    c.unread ? h('span', { class: 'msg-unread', 'aria-label': `${c.unread} unread` }, String(c.unread)) : null));
  }

  const pane = h('div', { class: 'msg-thread' });
  shell.appendChild(pane);
  const convo = convos.find((c) => c.id === ui.openId);
  if (!convo) { pane.appendChild(empty(convos.length ? 'Pick a conversation.' : 'Start one with "+ New message".')); return; }
  await thread(pane, convo, people, me, host, rerender);
}

function convoTitle(c, me, byId) {
  if (c.title) return c.title;
  const others = c.participantIds.filter((id) => id !== me.id).map((id) => byId.get(id)?.name).filter(Boolean);
  return others.length ? others.join(', ') : 'Just you';
}

async function thread(pane, convo, people, me, host, rerender) {
  const byId = new Map(people.map((m) => [m.id, m]));
  const [msgs, reads] = await Promise.all([backend.messages(convo.id), backend.readsFor(convo.id)]);
  if (!convo.oversight && convo.unread) await backend.markRead(convo.id, me.id);

  const parts = convo.participantIds.map((id) => byId.get(id)).filter(Boolean);
  pane.appendChild(h('div', { class: 'msg-thread-head' },
    h('button', { class: 'btn btn-sm btn-ghost msg-back', type: 'button', onclick: () => { ui.openId = ''; draw(host, rerender); } }, '← Back'),
    h('div', null,
      h('div', { class: 'msg-thread-title' }, convoTitle(convo, me, byId), ' ', h('span', { class: 'badge' }, KINDS[convo.kind])),
      peopleChips(parts, convo))));

  const body = h('div', { class: 'msg-thread-body', 'aria-live': 'polite' });
  pane.appendChild(body);
  const lastMine = [...msgs].reverse().find((m) => m.senderId === me.id && !m.hiddenAt);
  for (const m of msgs) {
    if (m.system) { body.appendChild(h('div', { class: 'msg-system' }, m.body)); continue; }
    const sender = byId.get(m.senderId);
    const mine = m.senderId === me.id;
    if (m.hiddenAt && me.role !== 'admin') {
      body.appendChild(h('div', { class: 'msg-bubble-row' + (mine ? ' mine' : '') }, h('div', { class: 'msg-bubble removed' }, 'Message removed')));
      continue;
    }
    const bubble = h('div', { class: 'msg-bubble' + (m.hiddenAt ? ' removed' : '') },
      mine ? null : h('div', { class: 'msg-from' }, sender?.name || 'Unknown', ' ', h('small', null, sender ? roleLabel(sender) : '')),
      m.body ? h('div', { class: 'msg-text' }, m.body) : null,
      m.attachment ? attachmentCard(m.attachment) : null,
      h('div', { class: 'msg-meta' }, time(m.at),
        m.hiddenAt ? ' · removed by sender (kept on record)' : null,
        mine && !m.hiddenAt ? ' · ' : null,
        mine && !m.hiddenAt ? h('button', {
          class: 'msg-link', type: 'button',
          onclick: async () => { if (await confirmDialog('Remove this message? It is hidden from the conversation but kept on record for admins.', 'Remove')) await backend.hide(m, me); },
        }, 'Remove') : null));
    body.appendChild(h('div', { class: 'msg-bubble-row' + (mine ? ' mine' : '') }, bubble));
    if (lastMine && m.id === lastMine.id) {
      const seen = reads.filter((r) => r.memberId !== me.id && r.at >= m.at).length;
      body.appendChild(h('div', { class: 'msg-seen' }, seen ? `Seen by ${seen} of ${parts.length - 1}` : 'Delivered'));
    }
  }

  // Composer.
  if (!canPost(me, convo)) {
    pane.appendChild(h('div', { class: 'msg-compose readonly' },
      convo.oversight ? 'You can read this as an admin. Only participants post here.'
        : 'Only coaches and admins post in announcements. Reply to a coach with "+ New message".'));
    return;
  }
  const hasMinor = parts.some((m) => m.role === 'player' && m.minor);
  const input = h('textarea', { class: 'msg-input', rows: 2, maxlength: 4000, placeholder: 'Write a message…', 'aria-label': 'Message' });
  input.value = ui.draft;
  const sendNow = async () => {
    try {
      const msg = await backend.send({ convo, sender: me, body: input.value, attachment: ui.attachment });
      if (msg) { ui.draft = ''; ui.attachment = null; }
    } catch (e) { toast(e.message, 'error'); }
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendNow(); } });
  pane.appendChild(h('div', { class: 'msg-compose' },
    isStaff(me) && hasMinor && inQuietHours() ? h('div', { class: 'alert' }, h('div', null, h('b', null, 'Quiet hours'),
      `It's between ${QUIET.start}:00 and ${QUIET.end}:00. Your message will send now, but notifications to players and parents wait until ${QUIET.end}:00.`)) : null,
    ui.attachment ? h('div', { class: 'msg-attach-preview' }, attachmentCard(ui.attachment),
      h('button', { class: 'btn btn-sm btn-ghost', type: 'button', onclick: () => { ui.attachment = null; ui.draft = input.value; draw(host, rerender); } }, 'Remove')) : null,
    h('div', { class: 'msg-compose-row' },
      isStaff(me) ? h('button', { class: 'btn', type: 'button', title: 'Share a player page or session from the lab', onclick: () => { ui.draft = input.value; pickAttachment(parts, host, rerender); } }, '📎 Share') : null,
      input,
      h('button', { class: 'btn btn-primary', type: 'button', onclick: sendNow }, 'Send'))));
}

function peopleChips(parts, convo) {
  const chips = h('div', { class: 'msg-people' }, parts.map((m) => h('span', {
    class: 'msg-person' + (convo.lockedIds?.includes(m.id) ? ' locked' : ''),
    title: convo.lockedIds?.includes(m.id) ? 'Added automatically: parent/guardian of a player under 18. Cannot be removed.' : roleLabel(m),
  }, convo.lockedIds?.includes(m.id) ? '🔒 ' : '', m.name, h('small', null, ' · ', roleLabel(m)))));
  if (parts.length <= 4) return chips;
  return h('details', { class: 'msg-people-more' }, h('summary', null, `${parts.length} people`), chips);
}

function attachmentCard(a) {
  const href = a.type === 'player' ? `#/players/${encodeURIComponent(a.id)}` : a.type === 'session' ? '#/import' : '#/';
  return h('a', { class: 'msg-attach', href }, h('span', { class: 'msg-attach-ico' }, a.type === 'player' ? '☰' : '◎'),
    h('span', null, h('b', null, a.label), h('small', null, a.type === 'player' ? 'Open player development page' : 'Session in the lab')));
}

// Share something from the lab: a player's page or one of their sessions.
function pickAttachment(parts, host, rerender) {
  const labIds = new Set(parts.map((m) => m.labId).filter(Boolean));
  const players = state.players.filter((p) => !p.nonPlayer && !p.archived)
    .sort((a, b) => Number(labIds.has(b.id)) - Number(labIds.has(a.id)) || a.name.localeCompare(b.name));
  if (!players.length) { toast('No players in the lab yet. Import data or log a session first.'); return; }
  let pid = players[0].id;
  const sessionSel = h('div');
  const fillSessions = () => {
    clear(sessionSel);
    const ss = state.sessions.filter((s) => (s.pitchers || []).includes(pid) || (s.batters || []).includes(pid))
      .sort((a, b) => b.date.localeCompare(a.date)).slice(0, 12);
    sessionSel.appendChild(h('label', { class: 'field' }, h('span', null, 'Or a session'),
      select([['', '— Player page —'], ...ss.map((s) => [s.id, `${s.date} · ${s.label || s.type}`])], '', () => {})));
  };
  fillSessions();
  const dlg = h('dialog', { 'aria-label': 'Share from the lab' },
    h('h3', null, 'Share from the lab'),
    h('label', { class: 'field' }, h('span', null, 'Player'), select(players.map((p) => [p.id, p.name + (labIds.has(p.id) ? ' (in this chat)' : '')]), pid, (v) => { pid = v; fillSessions(); })),
    sessionSel,
    h('p', { class: 'muted' }, 'In this prototype the link opens the page on this computer. In the online version parents see a read-only snapshot.'),
    h('div', { class: 'btn-row', style: { justifyContent: 'flex-end' } },
      h('button', { class: 'btn', type: 'button', onclick: () => dlg.close() }, 'Cancel'),
      h('button', { class: 'btn btn-primary', type: 'button', onclick: () => {
        const sid = sessionSel.querySelector('select').value;
        const p = players.find((x) => x.id === pid);
        const s = state.sessions.find((x) => x.id === sid);
        ui.attachment = s ? { type: 'session', id: s.id, label: `${p.name} · ${s.date} ${s.label || s.type}` } : { type: 'player', id: p.id, label: `${p.name} · player page` };
        dlg.close();
        draw(host, rerender);
      } }, 'Attach')));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.appendChild(dlg);
  dlg.showModal();
}

// ---------- new conversation ----------
function newConversation(me, people, host, rerender) {
  const kinds = isStaff(me) ? ['direct', 'group', 'announcement'] : ['direct'];
  let kind = kinds[0];
  const picked = new Set();
  let search = '';
  const titleIn = h('input', { type: 'text', placeholder: 'e.g. 17U pitchers', maxlength: 80 });
  const teams = [...new Set(people.flatMap((m) => m.teams || []))].sort();

  const listBox = h('div', { class: 'msg-pick' });
  const planBox = h('div', { class: 'msg-plan' });
  const startBtn = h('button', { class: 'btn btn-primary', type: 'button' }, 'Start conversation');
  const titleField = h('label', { class: 'field' }, h('span', null, 'Name'), titleIn);
  const teamRow = h('div', { class: 'btn-row' });
  const hint = h('p', { class: 'muted' });
  const HINTS = {
    direct: isStaff(me) ? 'One person. If they are under 18, their parent or guardian is added.' : 'You can message coaches and admins.',
    group: 'Everyone in the group can reply.',
    announcement: 'Only staff post; everyone else reads.',
  };

  const candidates = () => people.filter((m) => m.id !== me.id).filter((m) => {
    if (isStaff(me)) return true;
    return isStaff(m); // parents and adult players can only message staff
  });

  const update = () => {
    hint.textContent = HINTS[kind];
    titleField.style.display = kind === 'direct' ? 'none' : '';
    teamRow.style.display = kind === 'direct' ? 'none' : '';
    clear(listBox);
    const q = search.toLowerCase();
    for (const m of candidates().filter((x) => !q || x.name.toLowerCase().includes(q))) {
      const cb = h('input', { type: kind === 'direct' ? 'radio' : 'checkbox', name: 'pick', checked: picked.has(m.id) });
      cb.addEventListener('change', () => {
        if (kind === 'direct') picked.clear();
        if (cb.checked) picked.add(m.id); else picked.delete(m.id);
        update();
      });
      listBox.appendChild(h('label', { class: 'msg-pick-row' }, cb, h('span', null, m.name), h('small', { class: 'muted' }, roleLabel(m), m.teams?.length ? ' · ' + m.teams.join(', ') : '')));
    }
    const plan = planConversation({ creator: me, kind, picked: people.filter((m) => picked.has(m.id)), members: people });
    clear(planBox);
    if (picked.size) {
      planBox.appendChild(h('div', null, h('b', null, `${plan.participants.length} people will be in this conversation`)));
      if (plan.added.length) planBox.appendChild(h('div', { class: 'alert good' }, h('div', null, h('b', null, 'Added for safeguarding'), `${plan.added.map((m) => m.name).join(', ')} (parent/guardian of a player under 18).`)));
      plan.notes.forEach((n) => planBox.appendChild(h('div', { class: 'alert' }, h('div', null, n))));
      plan.errors.forEach((e) => planBox.appendChild(h('div', { class: 'alert critical' }, h('div', null, h('b', null, 'Not allowed'), e))));
    }
    startBtn.disabled = !picked.size || !plan.ok || (kind !== 'direct' && !titleIn.value.trim());
  };

  for (const t of teams) {
    teamRow.appendChild(h('button', { class: 'chip', type: 'button', onclick: () => {
      people.filter((m) => m.id !== me.id && m.teams?.includes(t) && candidates().includes(m)).forEach((m) => picked.add(m.id));
      if (!titleIn.value) titleIn.value = kind === 'announcement' ? `${t} team announcements` : `${t} team`;
      update();
    } }, `+ Whole ${t} team`));
  }
  titleIn.addEventListener('input', update);

  startBtn.addEventListener('click', async () => {
    try {
      const c = await backend.startConversation({ creator: me, kind, title: kind === 'direct' ? '' : titleIn.value.trim(), picked: people.filter((m) => picked.has(m.id)) });
      dlg.close();
      ui.tab = 'inbox';
      ui.openId = c.id;
      draw(host, rerender);
    } catch (e) { toast(e.message, 'error'); }
  });

  const dlg = h('dialog', { class: 'msg-dialog', 'aria-label': 'New message' },
    h('h3', null, 'New message'),
    kinds.length > 1 ? h('div', { class: 'chips' }, kinds.map((k) => {
      const b = h('button', { class: 'chip chip-lg', type: 'button', 'aria-pressed': String(k === kind), onclick: () => {
        kind = k; picked.clear();
        dlg.querySelectorAll('.chips .chip-lg').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
        update();
      } }, KINDS[k]);
      return b;
    })) : null,
    hint,
    titleField,
    teamRow,
    h('input', { type: 'search', placeholder: 'Search people', 'aria-label': 'Search people', oninput: (e) => { search = e.target.value; update(); } }),
    listBox,
    planBox,
    h('div', { class: 'btn-row', style: { justifyContent: 'flex-end' } },
      h('button', { class: 'btn', type: 'button', onclick: () => dlg.close() }, 'Cancel'),
      startBtn));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.appendChild(dlg);
  update();
  dlg.showModal();
}

// ---------- people ----------
function peopleTab(out, people, me, host, rerender) {
  const byId = new Map(people.map((m) => [m.id, m]));
  if (people.length) {
    out.appendChild(card(`People (${people.length})`,
      table([
        { label: 'Name', value: (m) => m.name },
        { label: 'Role', value: (m) => roleLabel(m) },
        { label: 'Teams', value: (m) => (m.teams || []).join(', ') },
        { label: 'Linked to', value: (m) => m.role === 'parent' ? (m.childIds || []).map((id) => byId.get(id)?.name).filter(Boolean).join(', ')
          : m.role === 'player' && m.minor ? (guardiansOf(m, people).map((g) => g.name).join(', ') || '⚠ No guardian on file') : '' },
      ], [...people].sort((a, b) => a.role.localeCompare(b.role) || a.name.localeCompare(b.name)), { compact: true }),
      h('div', { class: 'card-note' }, 'In the online version, each person gets an invite link by email and signs in on their own phone. Only admins add people.')));
  }

  const name = h('input', { type: 'text', placeholder: 'Full name', maxlength: 80 });
  const team = h('input', { type: 'text', placeholder: '17U', maxlength: 20 });
  let role = 'parent';
  const minor = h('input', { type: 'checkbox', checked: true });
  const childSel = h('select', { multiple: true, size: 4, 'aria-label': 'Their players' },
    people.filter((m) => m.role === 'player').map((p) => h('option', { value: p.id }, p.name)));
  const labPlayers = state.players.filter((p) => !p.nonPlayer && !p.archived && !people.some((m) => m.labId === p.id));
  const labSel = select([['', '— not linked —'], ...labPlayers.map((p) => [p.id, p.name])], '', (v) => { if (v && !name.value) name.value = labPlayers.find((p) => p.id === v)?.name || ''; });
  const minorField = h('label', { class: 'field' }, h('span', null, 'Under 18'), minor);
  const childField = h('label', { class: 'field' }, h('span', null, 'Their player(s)'), childSel);
  const labField = h('label', { class: 'field' }, h('span', null, 'Lab player'), labSel);
  const sync = () => {
    minorField.style.display = role === 'player' ? '' : 'none';
    labField.style.display = role === 'player' ? '' : 'none';
    childField.style.display = role === 'parent' ? '' : 'none';
  };
  out.appendChild(card('Add a person',
    h('div', { class: 'filters' },
      h('label', { class: 'field' }, h('span', null, 'Name'), name),
      h('label', { class: 'field' }, h('span', null, 'Role'), select(Object.entries(ROLES), role, (v) => { role = v; sync(); })),
      h('label', { class: 'field' }, h('span', null, 'Team'), team),
      minorField, labField, childField,
      h('button', { class: 'btn btn-primary', type: 'button', onclick: async () => {
        if (!name.value.trim()) { toast('Enter a name', 'error'); return; }
        const m = { name: name.value.trim(), role, teams: team.value.trim() ? [team.value.trim()] : [] };
        if (role === 'player') { m.minor = minor.checked; m.labId = labSel.value; }
        if (role === 'parent') m.childIds = [...childSel.selectedOptions].map((o) => o.value);
        await backend.saveMember(m);
        ui.tab = 'people';
        toast(`${m.name} added`);
        draw(host, rerender);
      } }, 'Add'))));
  sync();
  out.appendChild(h('div', { class: 'btn-row' },
    h('button', { class: 'btn', type: 'button', onclick: async () => {
      if (await confirmDialog('Replace everyone and every message here with the demo people?', 'Reset demo')) { ui.openId = ''; await backend.seed(state.players); toast('Demo reset'); }
    } }, 'Reset to demo people')));
  void me;
}

// ---------- safeguards ----------
function rulesTab(out) {
  const rules = [
    ['No one-to-one messages with a player under 18', 'When a coach messages a minor, their parent or guardian is added automatically and can\'t be removed. This follows the Coaching Association of Canada Rule of Two.'],
    ['Two adults in every conversation with a minor', 'If a player has no guardian on file, a second coach or admin must be in the conversation instead.'],
    ['Players under 18 can\'t start conversations', 'They can reply in any conversation they\'re part of. Players 18+ can message staff directly.'],
    ['Parents message staff, not other families', 'Parents can start a conversation with a coach or admin. Group chats and announcements are started by staff.'],
    ['Announcements are one-way', 'Only staff post in an announcement channel; everyone else reads. Families reply to a coach in a separate message.'],
    ['Nothing is erased', 'People can remove their own message from view, but it stays on record. Admins can read every conversation for oversight.'],
    ['Quiet hours', `Staff messages to players and parents between ${QUIET.start}:00 and ${QUIET.end}:00 send, but notifications wait until morning.`],
  ];
  out.appendChild(card('Safeguards built into messaging',
    h('ol', { class: 'msg-rules' }, rules.map(([t, d]) => h('li', null, h('b', null, t), h('div', { class: 'muted' }, d)))),
    h('div', { class: 'card-note' }, 'These rules live in one place (js/messenger/policy.js) and the database enforces the same rules in the online version, so the app can\'t be used to get around them. Check them against your provincial association\'s safe sport policy before launch.')));
}
