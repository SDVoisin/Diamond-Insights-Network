// Safeguarding rules for coach / parent / player messaging.
//
// These follow the Coaching Association of Canada "Rule of Two" guidance for
// electronic communication: no one-to-one messages between an adult and a
// minor athlete; messages go to the group and/or include the parent or
// guardian; everything is kept on record.
//
// The same rules are enforced server-side in supabase/messenger.sql
// (start_conversation and the RLS policies). Keep the two in step: the
// cases in tools/test_messenger_policy.mjs run against this file and
// supabase/test_messenger.sql runs the same scenarios against Postgres.

export const ROLES = {
  admin: 'Admin',
  coach: 'Coach',
  parent: 'Parent / guardian',
  player: 'Player',
};

export const KINDS = {
  announcement: 'Announcement',
  group: 'Group',
  direct: 'Direct',
};

export const isStaff = (m) => m && (m.role === 'admin' || m.role === 'coach');
export const isAdult = (m) => m && !(m.role === 'player' && m.minor);

// Guardians on file for a minor player.
export function guardiansOf(player, members) {
  return members.filter((m) => m.role === 'parent' && (m.childIds || []).includes(player.id));
}

// Work out who a new conversation would actually include, and whether it
// is allowed. `creator` is the member starting it; `picked` are the members
// they chose. Returns { ok, participants, added, errors, notes }.
//   participants: final member list (creator first), including
//                 guardians added automatically for each minor.
//   added:        members the rules added (shown in the UI as locked).
export function planConversation({ creator, kind, picked, members }) {
  const errors = [];
  const notes = [];
  if (!creator) return { ok: false, participants: [], added: [], errors: ['No sender'], notes };
  const chosen = [creator, ...picked.filter((m) => m.id !== creator.id)];

  // Who may start what.
  if (kind === 'announcement' || kind === 'group') {
    if (!isStaff(creator)) errors.push('Only coaches and admins can start group chats and announcements.');
  }
  if (kind === 'direct') {
    if (picked.length !== 1) errors.push('A direct message goes to exactly one person.');
    const other = picked[0];
    if (creator.role === 'player' && creator.minor) {
      errors.push('Players under 18 cannot start conversations. A coach or parent can start one that includes them.');
    } else if (creator.role === 'player' && other && !isStaff(other)) {
      errors.push('Players can only message staff.');
    }
    if (creator.role === 'parent' && other && !isStaff(other)) {
      errors.push('Parents can message coaches and admins, not other families.');
    }
  }

  // Rule of Two: every minor in the conversation brings their guardians.
  const added = [];
  const ids = new Set(chosen.map((m) => m.id));
  for (const m of chosen) {
    if (m.role === 'player' && m.minor) {
      const gs = guardiansOf(m, members);
      if (!gs.length) notes.push(`${m.name} has no guardian on file; a second staff member must be included.`);
      for (const g of gs) {
        if (!ids.has(g.id)) { ids.add(g.id); added.push(g); }
      }
    }
  }
  const participants = [...chosen, ...added];

  const hasMinor = participants.some((m) => m.role === 'player' && m.minor);
  if (hasMinor) {
    const adults = participants.filter(isAdult);
    const staff = participants.filter(isStaff);
    const minorsWithoutGuardian = participants.filter((m) => m.role === 'player' && m.minor && !guardiansOf(m, members).length);
    if (adults.length < 2) errors.push('A conversation with a player under 18 needs at least two adults.');
    if (minorsWithoutGuardian.length && staff.length < 2) {
      errors.push(`Add a second coach or admin, or add a guardian for ${minorsWithoutGuardian.map((m) => m.name).join(', ')}.`);
    }
    if (kind === 'direct' && !errors.length) {
      notes.push('Because a player under 18 is included, this becomes a small group with their parent or guardian.');
    }
  }

  // A direct message that grew because of the rule becomes a group.
  const finalKind = kind === 'direct' && participants.length > 2 ? 'group' : kind;
  return { ok: errors.length === 0, kind: finalKind, participants, added, errors, notes };
}

// Who can post in a conversation.
export function canPost(member, convo) {
  if (!member || !convo) return false;
  if (!convo.participantIds.includes(member.id)) return false;
  if (convo.kind === 'announcement') return isStaff(member);
  return true;
}

// Who can read a conversation: its participants, plus admins (oversight).
export function canRead(member, convo) {
  if (!member || !convo) return false;
  return member.role === 'admin' || convo.participantIds.includes(member.id);
}

// Guardians added by the rules cannot be removed while the minor is in
// the conversation.
export function canRemove(actor, convo, target, members) {
  if (!isStaff(actor)) return false;
  if (target.id === convo.createdBy) return false;
  const minors = convo.participantIds.map((id) => members.find((m) => m.id === id))
    .filter((m) => m && m.role === 'player' && m.minor);
  if (target.role === 'parent' && minors.some((p) => (target.childIds || []).includes(p.id))) return false;
  return true;
}

// Quiet hours: staff messages to players sent late at night are allowed but
// flagged, and notifications wait until morning. Hours are local time.
export const QUIET = { start: 22, end: 7 };
export function inQuietHours(date = new Date(), quiet = QUIET) {
  const hr = date.getHours();
  return quiet.start > quiet.end ? hr >= quiet.start || hr < quiet.end : hr >= quiet.start && hr < quiet.end;
}
