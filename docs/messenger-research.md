# In-app messenger: research and prototype

Goal: coaches, parents and players talk to each other inside Diamond Insights instead of over texts, group chats and email. That way every conversation sits next to the player's development data, and the organization can add teams and families without losing track of who said what to whom.

This document covers what the messenger has to do, the safeguarding rules it must enforce, build-vs-buy options, a recommended architecture, and a phased plan. A working prototype is in the lab (**Messages** in the sidebar), and the production database schema with the same safeguards is in `supabase/messenger.sql`.

> I couldn't open https://app.diamondinsightsnetwork.com/dev from my sandbox (the host didn't resolve from there), so the prototype lives in the Player Development Lab. The design is backend-first, so it can move into that app whatever it's built with.

---

## 1. Who talks to whom

| From → To | Admin | Coach | Parent | Player 18+ | Player under 18 |
|---|---|---|---|---|---|
| **Admin / Coach** | ✅ | ✅ | ✅ | ✅ | ✅ guardian added automatically |
| **Parent** | ✅ | ✅ | ❌ no family-to-family | ❌ | ❌ |
| **Player 18+** | ✅ | ✅ | ❌ | ❌ | ❌ |
| **Player under 18** | replies only, can't start a conversation | | | | |

Conversation types:

- **Announcement**: one-way, team-wide. Staff post; players and parents read. Replaces the "team blast" text.
- **Group**: everyone replies, such as a pitching group, a parents' travel group or a coaching staff room. Staff start these.
- **Direct**: one person to one person. A direct message to a player under 18 automatically becomes a small group with their parent or guardian.

## 2. Safeguarding (non-negotiable for a youth program)

The Coaching Association of Canada's **Rule of Two** applies to electronic communication. Its guidance is to send communications to the group and/or include the parent or guardian, with no one-to-one messaging with minors. It also says communications should be logged and shareable with parents and the organization. Sport bodies differ on details, such as the age cut-off and whether the rule also applies to adult athletes. **Check the final rules against Baseball Canada's and your provincial association's safe sport policy before launch.**

Rules built into the prototype and the database:

1. **No coach–minor one-to-one.** Messaging a player under 18 adds their guardian(s), locked so they can't be removed.
2. **Two adults minimum** in any conversation with a minor. If a minor has no guardian on file, a second coach or admin must be in it.
3. **Minors can't start conversations.** They reply in conversations they're part of.
4. **Parents message staff, not other families.** This protects family contact details and avoids side-channel drama.
5. **Announcements are one-way.**
6. **Nothing is erased.** "Remove" hides a message from view, but it stays on record. Nobody can edit or delete it, not even the app. Admins can read every conversation for oversight.
7. **Quiet hours**, 22:00–07:00 by default: messages send, but push notifications to players and families wait until morning.

These rules are enforced **in the database** (row-level security plus a single `start_conversation` function), not only in the app. A modified client or a bug can't create a private coach–minor thread or post as someone else. `supabase/test_messenger.sql` proves this with 23 scenarios, all passing.

## 3. Build vs buy

| Option | What it is | Pros | Cons |
|---|---|---|---|
| **Supabase (recommended)** | Hosted Postgres + Auth + Realtime + Storage | Safeguards enforced by row-level security in our own schema. Same database can hold the lab's Trackman, video and mechanics data, which fixes the "data lives on one iPad" problem. Canada (Central) region keeps data in Canada. SQL is portable and there's no lock-in. | We build the chat UI (the prototype already covers most of it) and push notifications. |
| Chat APIs (Stream, Sendbird, TalkJS) | Hosted chat with ready-made UI kits | Fastest to a polished chat UI, with moderation tools included. | Priced per monthly active user, which climbs as families are added. Comparison pages put 10,000 MAU at a few hundred US dollars a month, but check their current pricing pages. Rule of Two logic still has to be built on top of their permission model. Messages live outside our database, away from player data. |
| Firebase | Hosted NoSQL + Auth + messaging | Good push notifications, mature SDKs. | Security rules are harder to reason about for relationship rules like "guardian of a minor in this conversation". Weaker fit for the lab's analytical data. |
| Existing team apps (TeamSnap, GameChanger, SportsEngine…) | Off-the-shelf | Zero build. | No link to development data. Your org's safeguarding rules may not match theirs. Families end up with yet another app. |

**Recommendation:** Supabase in the Canada (Central) region. One backend serves both the messenger and the shared lab database. Pricing doesn't depend on how many parents sign up, and the safety rules sit in plain SQL that anyone can audit.

## 4. Architecture

```
 Phones / iPads / laptops (one web app, installable to the Home Screen)
   │  sign-in: email invite link (magic link) — no passwords for families
   ▼
 Supabase (Canada Central)
   ├─ Auth ─────────────── who you are
   ├─ Postgres ─────────── members, guardianships, conversations, messages
   │    └─ RLS + start_conversation()  ← Rule of Two enforced here
   ├─ Realtime ─────────── new messages stream to open apps (respects RLS)
   ├─ Storage ──────────── clips and report snapshots shared in chat
   └─ Edge Function ────── on new message → Web Push / email, honouring quiet hours
```

**Push notifications.** On iPhone and iPad, web push only works once the app is **added to the Home Screen** (iOS/iPadOS 16.4 and later). It also needs a web app manifest, and permission must be requested from a tap. Android and desktop browsers work without installing. Plan: an "Add to Home Screen" step in onboarding, with an email digest as the fallback for anyone who doesn't install. SMS works too but costs per message, and Canada's anti-spam law (CASL) means getting consent right. Leave it for later.

**Sharing development data in chat.** Coaches attach a player page, a session, a dev curve or a video clip. In the online version the attachment becomes a read-only snapshot stored with the message, so parents see exactly what the coach meant without getting access to the whole lab.

## 5. Scaling notes

- **Volume.** Even a large club (500 players, 1,000 parents, 50 staff) produces modest traffic for Postgres. The `messages(conversation_id, created_at)` index and paging by 50 keep threads fast.
- **Unread counts** come from one query (`my_inbox()`), not a query per conversation.
- **Realtime connection limits** depend on the Supabase plan. Check the plan limits against your peak concurrent users, for example everyone opening the app after a game.
- **Onboarding** is the real scaling problem, not servers. Admins import the roster (players with birth dates and guardians' emails), the system sends invite links, and guardianship links come from the roster rather than being hand-entered.
- **Teams and seasons.** Members carry team tags, so rolling to a new season means re-tagging, not new accounts.

## 6. Privacy checklist

- Collect only what messaging needs: name, role, team, guardian link, email. Store an *under-18* flag or birth date, not more.
- Guardian consent at signup for players under 18, recorded with a timestamp.
- Keep data in Canada (Canada Central region).
- Set a retention period for messages, for example keep for X years after a player leaves, and write it in the privacy notice.
- Admin oversight access is itself logged.
- Review against PIPEDA and the provincial rules that apply to you, with whoever handles your organization's legal or privacy questions.

## 7. Phased plan

| Phase | What | Outcome |
|---|---|---|
| **0 (done)** | Prototype in the lab: inbox, groups, announcements, Rule of Two, read receipts, quiet hours, share-from-lab. Database schema and safeguard tests. | Staff can try the flow and pressure-test the rules. |
| **1** | Supabase project (Canada Central). Email invites and sign-in. Roster import with guardians. Messenger connected to the database. Installable app (manifest + service worker). Push via an Edge Function. | Real coaches and parents messaging on their own phones. |
| **2** | Move lab data (sessions, pitches, video index, mechanics) to the same database. Attachments become stored snapshots. Parent and player read-only development views. | One shared system; no more per-iPad data. |
| **3** | Moderation (keyword flags, report a message), message templates, translations, attendance and RSVP in announcements, and a native wrapper if the App Store presence matters. | Polished product ready to scale across teams. |

## 8. Decisions needed

1. **What is app.diamondinsightsnetwork.com built with,** and where is its code? This decides whether the messenger plugs into it directly or the lab becomes the app.
2. **Age rule.** Under 18 everywhere, or does your provincial policy use a different cut-off? Should the Rule of Two also apply to adult players, as some sport bodies recommend?
3. **Who are admins** with oversight access?
4. **Supabase.** OK to create a project, and under whose account?
5. **Notifications.** Push plus an email fallback to start, with SMS later?

## Try the prototype

Open the lab → **Messages** → **Load demo people**. Then open the same page in a **second tab** and switch "Viewing as" to a parent. Message back and forth, and both tabs update live. Try starting a direct message to a minor (their guardian is added) and to the player with no guardian on file (blocked).

Run the checks:

```
node tools/test_messenger_policy.mjs                     # app-side rules
createdb msgtest && psql -d msgtest -f supabase/test_messenger.sql   # database rules
```

### Sources

- Coaching Association of Canada, Rule of Two: https://coach.ca/responsible-coaching-movement/rule-of-two
- CAC, Rule of Two in a virtual setting: https://coach.ca/sites/default/files/2020-05/Rule%20of%20Two%20in%20a%20Virtual%20Setting_EN_0.pdf
- Skate Canada, Rule of Two: https://skatecanada.ca/wp-content/uploads/2024/12/Rule-of-Two-EN.pdf
- Supabase regions: https://supabase.com/docs/guides/platform/regions
- WebKit, Web Push for Web Apps on iOS and iPadOS: https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/
- Chat API pricing comparison (TalkJS vs Stream): https://talkjs.com/compare/talkjs-vs-stream/
