// Prayer groups: a small private group (for example a parish prayer group) that shares a prayer list,
// taps "I prayed", prays today's Rosary together and can keep a nine-day novena.
//
//   GET    /api/groups                        my groups
//   POST   /api/groups {name}                 create a group (you become its leader)
//   GET    /api/groups/preview?code=          group name and size, before joining
//   POST   /api/groups/join {code}            join with an invite code
//   GET    /api/groups/:id?date=              the group: members, prayer list, today's devotions
//   PATCH  /api/groups/:id                    leader: rename, new invite code, start or end a novena
//   DELETE /api/groups/:id                    leader: delete the group
//   POST   /api/groups/:id/leave              leave the group
//   GET    /api/groups/:id/today?date=&hour=  a prayer for the group's intentions today (cached per day)
//   POST   /api/groups/:id/intentions         add a group intention {text, anonymous}
//   PATCH  /api/groups/:id/intentions/:iid    author or leader: mark answered / active
//   DELETE /api/groups/:id/intentions/:iid    author or leader: remove
//   POST   /api/groups/:id/prayed {target, date}   "I prayed" for an intention, the Rosary or the novena (once a day)
//
// Privacy: a group's name, members and prayer list are only shown to its members.

const MAX_GROUPS_PER_USER = 10;
const MAX_MEMBERS = 100;
const MAX_ACTIVE = 100;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY = 86400_000;

export const GROUP_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS groups (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, invite_code TEXT NOT NULL UNIQUE, owner_id TEXT NOT NULL,
    novena_title TEXT, novena_intention TEXT, novena_start TEXT, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS group_members (
    group_id TEXT NOT NULL, user_id TEXT NOT NULL, display_name TEXT NOT NULL, joined_at INTEGER NOT NULL,
    PRIMARY KEY (group_id, user_id))`,
  `CREATE INDEX IF NOT EXISTS group_members_by_user ON group_members (user_id)`,
  `CREATE TABLE IF NOT EXISTS group_intentions (
    id TEXT PRIMARY KEY, group_id TEXT NOT NULL, user_id TEXT NOT NULL, author_name TEXT,
    text TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS group_intentions_by_group ON group_intentions (group_id, status, created_at)`,
  `CREATE TABLE IF NOT EXISTS group_prayed (
    group_id TEXT NOT NULL, target TEXT NOT NULL, user_id TEXT NOT NULL, date TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY (group_id, target, user_id, date))`,
  `CREATE TABLE IF NOT EXISTS group_prayers (
    group_id TEXT NOT NULL, date TEXT NOT NULL, basis TEXT NOT NULL, word TEXT NOT NULL, prayer TEXT NOT NULL,
    verse_ids TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (group_id, date))`,
];

const GROUP_INTRO_TASK =
  'Reply with only one or two short sentences (no more than 40 words) to a prayer group, as their fatherly priest. ' +
  'Begin with "My children," and tenderly show that you see what they are carrying for one another, then offer them ' +
  "today's prayer for their intentions. Do not write the prayer itself.";

const GROUP_PRAYER_TASK =
  'Write the prayer for the group to pray together in their own voice (first person plural "we"), 130 to 180 words, with your ' +
  'warmth and fatherly gentleness. Mention each intention briefly. Begin with "Lord," or "Heavenly Father," or "Father God," ' +
  'and end with "Amen." Do not quote or cite Bible verses. Output only the prayer itself: no greeting, no title, no notes.';

function inviteCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return [...bytes].map(b => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
}

const cleanCode = v => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
const cleanName = v => String(v || '').replace(/\s+/g, ' ').trim().slice(0, 60);
const cleanText = v => String(v || '').replace(/\s+/g, ' ').trim().slice(0, 200);
const firstName = user => (String(user.name || '').trim().split(/\s+/)[0] || String(user.email || '').split('@')[0] || 'Member').slice(0, 40);

// The visitor's local date, accepted only if it is plausibly "today" somewhere on Earth.
function plausibleDate(date) {
  if (!ISO_DATE.test(String(date || ''))) return null;
  const t = Date.parse(date + 'T00:00:00Z');
  return Number.isFinite(t) && Math.abs(t - Date.now()) <= 2.2 * DAY ? date : null;
}

function novenaDay(start, date) {
  if (!start || !date) return null;
  const n = Math.round((Date.parse(date + 'T00:00:00Z') - Date.parse(start + 'T00:00:00Z')) / DAY) + 1;
  return n;
}

async function membership(env, groupId, userId) {
  return env.DB.prepare(
    `SELECT g.id, g.name, g.invite_code, g.owner_id, g.novena_title, g.novena_intention, g.novena_start, m.display_name
     FROM groups g JOIN group_members m ON m.group_id = g.id WHERE g.id = ? AND m.user_id = ?`
  ).bind(groupId, userId).first();
}

// Remove a user's group data when they delete their account. Groups they lead pass to the longest-standing
// member, or are deleted if they were the only member.
export function groupDeleteStatements(env, userId) {
  return [
    env.DB.prepare(`UPDATE groups SET owner_id = (
        SELECT m.user_id FROM group_members m WHERE m.group_id = groups.id AND m.user_id != ? ORDER BY m.joined_at ASC LIMIT 1)
      WHERE owner_id = ? AND EXISTS (SELECT 1 FROM group_members m WHERE m.group_id = groups.id AND m.user_id != ?)`)
      .bind(userId, userId, userId),
    env.DB.prepare(`DELETE FROM group_intentions WHERE group_id IN (SELECT id FROM groups WHERE owner_id = ?)`).bind(userId),
    env.DB.prepare(`DELETE FROM group_prayed WHERE group_id IN (SELECT id FROM groups WHERE owner_id = ?)`).bind(userId),
    env.DB.prepare(`DELETE FROM group_prayers WHERE group_id IN (SELECT id FROM groups WHERE owner_id = ?)`).bind(userId),
    env.DB.prepare(`DELETE FROM group_members WHERE group_id IN (SELECT id FROM groups WHERE owner_id = ?)`).bind(userId),
    env.DB.prepare(`DELETE FROM groups WHERE owner_id = ?`).bind(userId),
    env.DB.prepare(`DELETE FROM group_intentions WHERE user_id = ?`).bind(userId),
    env.DB.prepare(`DELETE FROM group_prayed WHERE user_id = ?`).bind(userId),
    env.DB.prepare(`DELETE FROM group_members WHERE user_id = ?`).bind(userId),
  ];
}

async function deleteGroup(env, groupId) {
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM group_intentions WHERE group_id = ?`).bind(groupId),
    env.DB.prepare(`DELETE FROM group_prayed WHERE group_id = ?`).bind(groupId),
    env.DB.prepare(`DELETE FROM group_prayers WHERE group_id = ?`).bind(groupId),
    env.DB.prepare(`DELETE FROM group_members WHERE group_id = ?`).bind(groupId),
    env.DB.prepare(`DELETE FROM groups WHERE id = ?`).bind(groupId),
  ]);
}

async function groupDetail(env, g, user, date) {
  const [members, intentions, answered, prayedRows] = await Promise.all([
    env.DB.prepare(`SELECT user_id, display_name FROM group_members WHERE group_id = ? ORDER BY joined_at ASC`).bind(g.id).all(),
    env.DB.prepare(
      `SELECT id, user_id, author_name, text, created_at FROM group_intentions
       WHERE group_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT ?`
    ).bind(g.id, MAX_ACTIVE).all(),
    env.DB.prepare(
      `SELECT id, user_id, author_name, text, updated_at FROM group_intentions
       WHERE group_id = ? AND status = 'answered' ORDER BY updated_at DESC LIMIT 20`
    ).bind(g.id).all(),
    date
      ? env.DB.prepare(`SELECT target, user_id FROM group_prayed WHERE group_id = ? AND date = ?`).bind(g.id, date).all()
      : Promise.resolve({ results: [] }),
  ]);

  const today = {};
  for (const r of prayedRows.results) {
    const t = (today[r.target] ||= { count: 0, me: false });
    t.count++;
    if (r.user_id === user.id) t.me = true;
  }
  const isOwner = g.owner_id === user.id;
  const item = (r) => ({
    id: r.id,
    text: r.text,
    author: r.author_name || 'A group member',
    mine: r.user_id === user.id,
    canEdit: r.user_id === user.id || isOwner,
    prayedToday: (today[r.id] || {}).count || 0,
    prayedByMe: !!(today[r.id] || {}).me,
  });

  let novena = null;
  if (g.novena_start) {
    const day = novenaDay(g.novena_start, date);
    novena = {
      title: g.novena_title, intention: g.novena_intention, startDate: g.novena_start, day,
      prayedToday: (today.novena || {}).count || 0, prayedByMe: !!(today.novena || {}).me,
    };
  }

  return {
    id: g.id,
    name: g.name,
    inviteCode: g.invite_code,
    isOwner,
    members: members.results.map(m => ({ name: m.display_name, isOwner: m.user_id === g.owner_id, me: m.user_id === user.id })),
    intentions: intentions.results.map(item),
    answered: answered.results.map(item),
    rosary: { prayedToday: (today.rosary || {}).count || 0, prayedByMe: !!(today.rosary || {}).me },
    novena,
  };
}

async function groupPrayer(env, g, date, hour, ctx) {
  const { results } = await env.DB.prepare(
    `SELECT text FROM group_intentions WHERE group_id = ? AND status = 'active' ORDER BY created_at ASC LIMIT 12`
  ).bind(g.id).all();
  const intentions = results.map(r => r.text);
  const day = ctx.churchDay(date);
  const novena = g.novena_start && (() => {
    const n = novenaDay(g.novena_start, date);
    return n >= 1 && n <= 9 ? `Day ${n} of our novena${g.novena_intention ? ' for ' + g.novena_intention : ''}` : null;
  })();
  const basis = await ctx.sha256(JSON.stringify([intentions, novena]));
  const cached = await env.DB.prepare(`SELECT basis, word, prayer, verse_ids FROM group_prayers WHERE group_id = ? AND date = ?`)
    .bind(g.id, date).first();
  if (cached && cached.basis === basis) {
    return { word: cached.word, prayer: cached.prayer, verses: ctx.expandVerses(ctx.safeParse(cached.verse_ids)), intentions: intentions.length };
  }

  const lines = [];
  if (intentions.length) {
    lines.push('Please pray with our prayer group today for these intentions we carry for one another:');
    intentions.forEach((t, n) => lines.push(`${n + 1}. ${t}`));
  } else {
    lines.push('Please pray with our prayer group today, for one another and for all who have asked for our prayers.');
  }
  if (novena) lines.push(`Today is ${novena}.`);
  lines.push(`It is ${day.weekday} ${ctx.partOfDay(hour)}${day.feast ? `, the feast of ${day.feast}` : ''}, in ${ctx.seasonPhrase(day.season)}.`);
  lines.push('I would like you to generate a prayer for our group to pray together today.');
  const verseTopic = intentions.join(' ') || 'community love one another intercession';

  const [{ word, prayer }, verseIds] = await Promise.all([
    ctx.generatePrayer(env, verseTopic, { request: lines.join('\n'), introTask: GROUP_INTRO_TASK, prayerTask: GROUP_PRAYER_TASK }),
    ctx.pickVerses(env, verseTopic),
  ]);
  if (!prayer) throw new Error('Empty prayer');
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO group_prayers (group_id, date, basis, word, prayer, verse_ids, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(group_id, date) DO UPDATE SET basis = excluded.basis, word = excluded.word, prayer = excluded.prayer,
         verse_ids = excluded.verse_ids, created_at = excluded.created_at`
    ).bind(g.id, date, basis, word, prayer, JSON.stringify(verseIds), Date.now()),
    env.DB.prepare(`DELETE FROM group_prayers WHERE group_id = ? AND created_at < ?`).bind(g.id, Date.now() - 4 * DAY),
  ]);
  return { word, prayer, verses: ctx.expandVerses(verseIds), intentions: intentions.length };
}

export async function handleGroups(request, env, url, ctx) {
  const { json, err, readJson } = ctx;
  const path = url.pathname;
  const user = await ctx.currentUser(request, env);
  if (!user) return err('Please sign in to use prayer groups.', 401);
  const now = Date.now();

  // ── list / create ──
  if (path === '/api/groups') {
    if (request.method === 'GET') {
      const { results } = await env.DB.prepare(
        `SELECT g.id, g.name, g.owner_id,
           (SELECT COUNT(*) FROM group_members x WHERE x.group_id = g.id) AS members,
           (SELECT COUNT(*) FROM group_intentions i WHERE i.group_id = g.id AND i.status = 'active') AS active
         FROM group_members m JOIN groups g ON g.id = m.group_id WHERE m.user_id = ? ORDER BY m.joined_at ASC`
      ).bind(user.id).all();
      return json({ groups: results.map(r => ({ id: r.id, name: r.name, isOwner: r.owner_id === user.id, members: r.members, active: r.active })) });
    }
    if (request.method === 'POST') {
      const body = await readJson(request);
      const name = cleanName(body.name);
      if (!name) return err('Give your group a name, such as "Tuesday Rosary group".', 400);
      const { n } = await env.DB.prepare(`SELECT COUNT(*) AS n FROM group_members WHERE user_id = ?`).bind(user.id).first();
      if (n >= MAX_GROUPS_PER_USER) return err(`You can be in up to ${MAX_GROUPS_PER_USER} groups.`, 409);
      const id = crypto.randomUUID();
      const code = inviteCode();
      await env.DB.batch([
        env.DB.prepare(`INSERT INTO groups (id, name, invite_code, owner_id, created_at) VALUES (?, ?, ?, ?, ?)`).bind(id, name, code, user.id, now),
        env.DB.prepare(`INSERT INTO group_members (group_id, user_id, display_name, joined_at) VALUES (?, ?, ?, ?)`).bind(id, user.id, firstName(user), now),
      ]);
      return json({ group: { id, name, inviteCode: code } }, 201);
    }
    return err('Method not allowed', 405);
  }

  // ── preview / join by invite code ──
  if (path === '/api/groups/preview' && request.method === 'GET') {
    const code = cleanCode(url.searchParams.get('code'));
    const g = code && await env.DB.prepare(
      `SELECT g.id, g.name, (SELECT COUNT(*) FROM group_members m WHERE m.group_id = g.id) AS members,
         EXISTS (SELECT 1 FROM group_members m WHERE m.group_id = g.id AND m.user_id = ?) AS joined
       FROM groups g WHERE g.invite_code = ?`
    ).bind(user.id, code).first();
    if (!g) return err('That invite link is not valid any more. Ask the group leader for a new one.', 404);
    return json({ group: { id: g.id, name: g.name, members: g.members, joined: !!g.joined } });
  }

  if (path === '/api/groups/join' && request.method === 'POST') {
    const code = cleanCode((await readJson(request)).code);
    const g = code && await env.DB.prepare(`SELECT id, name FROM groups WHERE invite_code = ?`).bind(code).first();
    if (!g) return err('That invite link is not valid any more. Ask the group leader for a new one.', 404);
    if (await membership(env, g.id, user.id)) return json({ group: { id: g.id, name: g.name } });
    const [{ n: mine }, { n: size }] = await Promise.all([
      env.DB.prepare(`SELECT COUNT(*) AS n FROM group_members WHERE user_id = ?`).bind(user.id).first(),
      env.DB.prepare(`SELECT COUNT(*) AS n FROM group_members WHERE group_id = ?`).bind(g.id).first(),
    ]);
    if (mine >= MAX_GROUPS_PER_USER) return err(`You can be in up to ${MAX_GROUPS_PER_USER} groups.`, 409);
    if (size >= MAX_MEMBERS) return err('This group is full.', 409);
    await env.DB.prepare(`INSERT OR IGNORE INTO group_members (group_id, user_id, display_name, joined_at) VALUES (?, ?, ?, ?)`)
      .bind(g.id, user.id, firstName(user), now).run();
    return json({ group: { id: g.id, name: g.name } }, 201);
  }

  // ── one group ──
  const m = path.match(/^\/api\/groups\/([0-9a-f-]{36})(?:\/(today|leave|prayed|intentions)(?:\/([0-9a-f-]{36}))?)?$/);
  if (!m) return err('Not found', 404);
  const [, groupId, sub, itemId] = m;
  const g = await membership(env, groupId, user.id);
  if (!g) return err('This group was not found, or you are not a member.', 404);
  const isOwner = g.owner_id === user.id;

  if (!sub) {
    if (request.method === 'GET') {
      const date = plausibleDate(url.searchParams.get('date'));
      return json({ group: await groupDetail(env, g, user, date) });
    }
    if (request.method === 'PATCH') {
      if (!isOwner) return err('Only the group leader can change the group.', 403);
      const body = await readJson(request);
      const sets = [], vals = [];
      if ('name' in body) { const n = cleanName(body.name); if (!n) return err('The group needs a name.', 400); sets.push('name = ?'); vals.push(n); }
      if (body.newInviteCode) { sets.push('invite_code = ?'); vals.push(inviteCode()); }
      if ('novena' in body) {
        if (body.novena === null) {
          sets.push('novena_title = NULL', 'novena_intention = NULL', 'novena_start = NULL');
        } else {
          const title = cleanName(body.novena.title) || 'Our novena';
          const intention = cleanText(body.novena.intention);
          const start = plausibleDate(body.novena.startDate) || (ISO_DATE.test(String(body.novena.startDate || '')) ? body.novena.startDate : null);
          if (!start) return err('Choose the day the novena starts.', 400);
          sets.push('novena_title = ?', 'novena_intention = ?', 'novena_start = ?');
          vals.push(title, intention || null, start);
        }
      }
      if (!sets.length) return err('Nothing to change.', 400);
      await env.DB.prepare(`UPDATE groups SET ${sets.join(', ')} WHERE id = ?`).bind(...vals, groupId).run();
      if ('novena' in body) await env.DB.prepare(`DELETE FROM group_prayed WHERE group_id = ? AND target = 'novena'`).bind(groupId).run();
      return json({ ok: true });
    }
    if (request.method === 'DELETE') {
      if (!isOwner) return err('Only the group leader can delete the group.', 403);
      await deleteGroup(env, groupId);
      return json({ ok: true });
    }
    return err('Method not allowed', 405);
  }

  if (sub === 'leave' && request.method === 'POST' && !itemId) {
    const { results: others } = await env.DB.prepare(
      `SELECT user_id FROM group_members WHERE group_id = ? AND user_id != ? ORDER BY joined_at ASC LIMIT 1`
    ).bind(groupId, user.id).all();
    if (!others.length) { await deleteGroup(env, groupId); return json({ ok: true, deleted: true }); }
    const stmts = [env.DB.prepare(`DELETE FROM group_members WHERE group_id = ? AND user_id = ?`).bind(groupId, user.id)];
    if (isOwner) stmts.push(env.DB.prepare(`UPDATE groups SET owner_id = ? WHERE id = ?`).bind(others[0].user_id, groupId));
    await env.DB.batch(stmts);
    return json({ ok: true });
  }

  if (sub === 'today' && request.method === 'GET' && !itemId) {
    const date = plausibleDate(url.searchParams.get('date'));
    if (!date) return err('Please send your local date.', 400);
    const hour = Math.min(23, Math.max(0, parseInt(url.searchParams.get('hour') || '12', 10) || 0));
    try {
      return json(await groupPrayer(env, g, date, hour, ctx));
    } catch (e) {
      return ctx.aiErrorResponse(e);
    }
  }

  if (sub === 'prayed' && request.method === 'POST' && !itemId) {
    const body = await readJson(request);
    const date = plausibleDate(body.date);
    if (!date) return err('Please send your local date.', 400);
    const target = String(body.target || '');
    if (!['rosary', 'novena'].includes(target)) {
      const ok = /^[0-9a-f-]{36}$/.test(target) && await env.DB.prepare(
        `SELECT 1 FROM group_intentions WHERE id = ? AND group_id = ? AND status = 'active'`
      ).bind(target, groupId).first();
      if (!ok) return err('That intention is no longer on the list.', 404);
    }
    await env.DB.batch([
      env.DB.prepare(`INSERT OR IGNORE INTO group_prayed (group_id, target, user_id, date, created_at) VALUES (?, ?, ?, ?, ?)`)
        .bind(groupId, target, user.id, date, now),
      env.DB.prepare(`DELETE FROM group_prayed WHERE group_id = ? AND created_at < ?`).bind(groupId, now - 14 * DAY),
    ]);
    const { n } = await env.DB.prepare(`SELECT COUNT(*) AS n FROM group_prayed WHERE group_id = ? AND target = ? AND date = ?`)
      .bind(groupId, target, date).first();
    return json({ prayedToday: n, prayedByMe: true });
  }

  if (sub === 'intentions') {
    if (request.method === 'POST' && !itemId) {
      const body = await readJson(request);
      const text = cleanText(body.text);
      if (!text) return err('Write a few words about who or what to pray for.', 400);
      const { n } = await env.DB.prepare(`SELECT COUNT(*) AS n FROM group_intentions WHERE group_id = ? AND status = 'active'`).bind(groupId).first();
      if (n >= MAX_ACTIVE) return err(`The group list can hold up to ${MAX_ACTIVE} intentions. Mark some as answered first.`, 409);
      const id = crypto.randomUUID();
      const author = body.anonymous ? null : g.display_name;
      await env.DB.prepare(
        `INSERT INTO group_intentions (id, group_id, user_id, author_name, text, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`
      ).bind(id, groupId, user.id, author, text, now, now).run();
      return json({ intention: { id, text, author: author || 'A group member' } }, 201);
    }
    if (!itemId) return err('Method not allowed', 405);
    const row = await env.DB.prepare(`SELECT user_id FROM group_intentions WHERE id = ? AND group_id = ?`).bind(itemId, groupId).first();
    if (!row) return err('That intention was not found.', 404);
    if (row.user_id !== user.id && !isOwner) return err('Only the person who added it, or the group leader, can change it.', 403);
    if (request.method === 'PATCH') {
      const { status } = await readJson(request);
      if (!['active', 'answered'].includes(status)) return err('Unknown status.', 400);
      await env.DB.prepare(`UPDATE group_intentions SET status = ?, updated_at = ? WHERE id = ?`).bind(status, now, itemId).run();
      return json({ ok: true });
    }
    if (request.method === 'DELETE') {
      await env.DB.batch([
        env.DB.prepare(`DELETE FROM group_intentions WHERE id = ?`).bind(itemId),
        env.DB.prepare(`DELETE FROM group_prayed WHERE group_id = ? AND target = ?`).bind(groupId, itemId),
      ]);
      return json({ ok: true });
    }
  }

  return err('Method not allowed', 405);
}
