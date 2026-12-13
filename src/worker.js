// Almighty — Cloudflare Worker
// Serves the site from /public and provides:
//   POST   /api/prayer          generate a prayer + related Bible verses (Workers AI)
//   GET    /api/config          public settings for the page (Google client ID, AdSense)
//   POST   /api/auth/google     exchange a Google sign-in credential for a session
//   GET    /api/me              the signed-in user, or null
//   POST   /api/logout          end the session
//   GET    /api/prayers         the user's saved prayers
//   POST   /api/prayers         save a prayer
//   DELETE /api/prayers/:id     remove a saved prayer
//   GET    /api/today           a ready prayer: personal (intentions/history) or for this moment
//   GET/POST /api/intentions, PATCH/DELETE /api/intentions/:id   the user's prayer intentions
//   GET/PUT  /api/settings      personalisation opt-in
//   GET    /ads.txt             AdSense authorised-seller file (from ADSENSE_CLIENT)

import { VERSES } from './verses.js';
import { churchDay, seasonPhrase, partOfDay } from './calendar.js';
import { GROUP_SCHEMA, handleGroups, groupDeleteStatements } from './groups.js';

const MODEL = '@cf/meta/llama-3.1-8b-instruct-fast';
const SESSION_DAYS = 30;
const MAX_TOPIC = 300;
const MAX_PRAYER = 4000;
const MAX_SAVED = 500;

const VERSE_BY_ID = new Map(VERSES.map(v => [v.id, v]));
const DEFAULT_VERSES = ['phil4_6', 'ps46_1', 'num6_24'];

const PERSONA =
  'You are a fatherly priest who is warm and kind. Every time someone asks you for something, you respond in that character: ' +
  'gentle, loving and reassuring, the way a good father speaks to his own child. The people you help are Catholic or other Christians. ' +
  'You never claim to hear confession, grant absolution or give sacraments, and you never promise to be with them later or follow up. ' +
  'If someone mentions thoughts of suicide, self-harm, abuse or danger, you lovingly urge them to contact local emergency services ' +
  'or a crisis line now, and to reach out to a trusted person, priest or pastor.';

const INTRO_TASK =
  'Reply with only one or two short sentences (no more than 40 words) to the person, as their fatherly priest. ' +
  'Begin with "My child," acknowledge with tenderness what they are going through, then offer them the prayer that follows, ' +
  'for example "Here is a prayer for you; pray it slowly, and know God is near." Do not write the prayer itself.';

const MOMENT_INTRO_TASK =
  'Reply with only one or two short sentences (no more than 40 words) to the person, as their fatherly priest. ' +
  'Begin with "My child," and gently mention the time of day and the day or season in the Church year you are given, ' +
  'then offer them the prayer that follows. Do not guess at their troubles. Do not write the prayer itself.';

const INTENTIONS_INTRO_TASK =
  'Reply with only one or two short sentences (no more than 40 words) to the person, as their fatherly priest. ' +
  'Begin with "My child," and tenderly show that you remember what they are carrying, then offer them today\'s prayer ' +
  'for their intentions. Do not write the prayer itself.';

const PRAYER_VERSION = 'v2'; // bump when PRAYER_TASK changes, so cached daily prayers refresh

const PRAYER_TASK = [
  'Write the prayer for them to pray in their own voice (first person "I"), 190 to 240 words.',
  'Voice: fresh, modern and natural, the way a young believer actually talks to God today. Short, clear sentences;',
  'warm and honest, never stiff, churchy or archaic (no "thee", "thou" or "we beseech").',
  'Shape it in three movements:',
  '1. Own it: name plainly and honestly what they are bringing, in their own words, and take ownership of their part',
  '(for example "I choose to…", "I\'m ready to…", "I\'m taking the next step by…"), while trusting God with what is beyond them.',
  '2. Trust: hand it to God with confidence in his love and faithfulness.',
  '3. Look forward: end on real hope, something good and concrete to look forward to (a new day, growth, peace, people they love,',
  'what God is already doing), spoken with quiet confidence (for example "I\'m looking forward to…", "I can\'t wait to see…").',
  'Vary your wording: do not start more than one sentence with the same phrase, and use any "looking forward" phrase only once.',
  'Keep the hope honest: never promise a specific outcome such as a cure, a job or a result; anchor it in God\'s presence and goodness.',
  'For grief or loss, stay gentle: let hope be comfort and the promise of God\'s nearness, not cheerfulness.',
  'Begin with "Lord," or "Heavenly Father," or "Father God," and end with "Amen." Do not quote or cite Bible verses.',
  'Output only the prayer itself: no greeting to them, no title, no headings or numbers, no notes.',
].join(' ');

// ───────────────────────── helpers ─────────────────────────

function json(obj, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extraHeaders },
  });
}

const err = (message, status) => json({ error: message }, status);

function sameOrigin(request) {
  const origin = request.headers.get('Origin');
  return !origin || origin === new URL(request.url).origin;
}

async function readJson(request) {
  try { return await request.json(); } catch { return {}; }
}

function getCookie(request, name) {
  const header = request.headers.get('Cookie') || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}

function b64urlToBytes(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}

function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sha256(text) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function expandVerses(ids) {
  return ids.map(id => VERSE_BY_ID.get(id)).filter(Boolean).map(({ id, ref, text }) => ({ id, ref, text }));
}

// ───────────────────────── database ─────────────────────────

let schemaReady = false;
async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, email TEXT, name TEXT, picture TEXT,
      provider TEXT NOT NULL DEFAULT 'google', created_at INTEGER NOT NULL, last_login INTEGER NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS prayers (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, topic TEXT NOT NULL, text TEXT NOT NULL,
      verse_ids TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS prayers_by_user ON prayers (user_id, created_at DESC)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS sessions_by_user ON sessions (user_id)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS intentions (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, text TEXT NOT NULL, due_date TEXT,
      status TEXT NOT NULL DEFAULT 'active', followed_up INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS intentions_by_user ON intentions (user_id, status)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS daily_prayers (
      user_id TEXT NOT NULL, date TEXT NOT NULL, basis TEXT NOT NULL, word TEXT NOT NULL, prayer TEXT NOT NULL,
      verse_ids TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (user_id, date))`),
    db.prepare(`CREATE TABLE IF NOT EXISTS moment_prayers (
      key TEXT PRIMARY KEY, word TEXT NOT NULL, prayer TEXT NOT NULL, verse_ids TEXT NOT NULL, created_at INTEGER NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS prayer_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, topic TEXT NOT NULL, created_at INTEGER NOT NULL)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS history_by_user ON prayer_history (user_id, created_at DESC)`),
    ...GROUP_SCHEMA.map(sql => db.prepare(sql)),
  ]);
  const { results: cols } = await db.prepare(`PRAGMA table_info(prayers)`).all();
  if (!cols.some(c => c.name === 'word')) {
    await db.prepare(`ALTER TABLE prayers ADD COLUMN word TEXT NOT NULL DEFAULT ''`).run();
  }
  const { results: userCols } = await db.prepare(`PRAGMA table_info(users)`).all();
  if (!userCols.some(c => c.name === 'personalize')) {
    await db.prepare(`ALTER TABLE users ADD COLUMN personalize INTEGER NOT NULL DEFAULT 0`).run();
  }
  schemaReady = true;
}

async function currentUser(request, env) {
  const token = getCookie(request, 'sid');
  if (!token) return null;
  await ensureSchema(env.DB);
  const row = await env.DB.prepare(
    `SELECT u.id, u.email, u.name, u.picture, u.personalize, s.expires_at FROM sessions s
     JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`
  ).bind(await sha256(token)).first();
  if (!row || row.expires_at < Date.now()) return null;
  return { id: row.id, email: row.email, name: row.name, picture: row.picture, personalize: !!row.personalize };
}

// ───────────────────────── Google sign-in ─────────────────────────

let googleKeys = null;
let googleKeysExpire = 0;

async function getGoogleKey(kid) {
  if (!googleKeys || Date.now() > googleKeysExpire || !googleKeys[kid]) {
    const res = await fetch('https://www.googleapis.com/oauth2/v3/certs');
    if (!res.ok) throw new Error('Could not load Google keys');
    const { keys } = await res.json();
    googleKeys = Object.fromEntries(keys.map(k => [k.kid, k]));
    const maxAge = /max-age=(\d+)/.exec(res.headers.get('Cache-Control') || '');
    googleKeysExpire = Date.now() + (maxAge ? Number(maxAge[1]) * 1000 : 3600_000);
  }
  return googleKeys[kid];
}

async function verifyGoogleCredential(credential, clientId) {
  const parts = String(credential || '').split('.');
  if (parts.length !== 3) throw new Error('Malformed credential');
  const [h, p, s] = parts;
  const header = JSON.parse(new TextDecoder().decode(b64urlToBytes(h)));
  const payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(p)));
  if (header.alg !== 'RS256') throw new Error('Unexpected algorithm');

  const jwk = await getGoogleKey(header.kid);
  if (!jwk) throw new Error('Unknown signing key');
  const key = await crypto.subtle.importKey(
    'jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']
  );
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5', key, b64urlToBytes(s), new TextEncoder().encode(`${h}.${p}`)
  );
  if (!valid) throw new Error('Bad signature');

  const now = Math.floor(Date.now() / 1000);
  if (!['accounts.google.com', 'https://accounts.google.com'].includes(payload.iss)) throw new Error('Bad issuer');
  if (payload.aud !== clientId) throw new Error('Wrong audience');
  if (!payload.exp || payload.exp < now - 60) throw new Error('Expired');
  if (!payload.sub) throw new Error('No subject');
  return payload;
}

async function handleGoogleAuth(request, env) {
  if (request.method !== 'POST') return err('Method not allowed', 405);
  const { credential } = await readJson(request);

  let p;
  try {
    p = await verifyGoogleCredential(credential, env.GOOGLE_CLIENT_ID);
  } catch (e) {
    console.warn('Google sign-in rejected:', e.message);
    return err('Sign-in could not be verified. Please try again.', 401);
  }

  await ensureSchema(env.DB);
  const userId = 'google:' + p.sub;
  const now = Date.now();
  const token = randomToken();
  const expires = now + SESSION_DAYS * 86400_000;

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, email, name, picture, provider, created_at, last_login)
       VALUES (?, ?, ?, ?, 'google', ?, ?)
       ON CONFLICT(id) DO UPDATE SET email = excluded.email, name = excluded.name,
         picture = excluded.picture, last_login = excluded.last_login`
    ).bind(userId, p.email || null, p.name || null, p.picture || null, now, now),
    env.DB.prepare(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)`)
      .bind(await sha256(token), userId, expires),
    env.DB.prepare(`DELETE FROM sessions WHERE user_id = ? AND expires_at < ?`).bind(userId, now),
  ]);

  const cookie = `sid=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`;
  return json(
    { user: { id: userId, email: p.email, name: p.name, picture: p.picture }, googleSub: p.sub },
    200,
    { 'Set-Cookie': cookie }
  );
}

async function handleLogout(request, env) {
  if (request.method !== 'POST') return err('Method not allowed', 405);
  const token = getCookie(request, 'sid');
  if (token) {
    await ensureSchema(env.DB);
    await env.DB.prepare(`DELETE FROM sessions WHERE token_hash = ?`).bind(await sha256(token)).run();
  }
  return json({ ok: true }, 200, { 'Set-Cookie': 'sid=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0' });
}

async function handleDeleteAccount(request, env) {
  const user = await currentUser(request, env);
  if (!user) return err('Please sign in first.', 401);
  await env.DB.batch([
    ...groupDeleteStatements(env, user.id),
    env.DB.prepare(`DELETE FROM prayers WHERE user_id = ?`).bind(user.id),
    env.DB.prepare(`DELETE FROM intentions WHERE user_id = ?`).bind(user.id),
    env.DB.prepare(`DELETE FROM daily_prayers WHERE user_id = ?`).bind(user.id),
    env.DB.prepare(`DELETE FROM prayer_history WHERE user_id = ?`).bind(user.id),
    env.DB.prepare(`DELETE FROM sessions WHERE user_id = ?`).bind(user.id),
    env.DB.prepare(`DELETE FROM users WHERE id = ?`).bind(user.id),
  ]);
  return json({ ok: true }, 200, { 'Set-Cookie': 'sid=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0' });
}

// ───────────────────────── saved prayers ─────────────────────────

async function handlePrayers(request, env, idFromPath) {
  const user = await currentUser(request, env);
  if (!user) return err('Please sign in to use saved prayers.', 401);

  if (request.method === 'GET' && !idFromPath) {
    const { results } = await env.DB.prepare(
      `SELECT id, topic, text, word, verse_ids, created_at FROM prayers
       WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`
    ).bind(user.id, MAX_SAVED).all();
    return json({
      prayers: results.map(r => ({
        id: r.id, topic: r.topic, text: r.text, word: r.word || '', createdAt: r.created_at,
        verses: expandVerses(safeParse(r.verse_ids)),
      })),
    });
  }

  if (request.method === 'POST' && !idFromPath) {
    const body = await readJson(request);
    const text = String(body.text || '').trim().slice(0, MAX_PRAYER);
    const word = String(body.word || '').trim().slice(0, 2000);
    const topic = String(body.topic || '').trim().slice(0, MAX_TOPIC) || 'Prayer';
    const verseIds = (Array.isArray(body.verseIds) ? body.verseIds : [])
      .filter(id => VERSE_BY_ID.has(id)).slice(0, 5);
    const createdAt = Number(body.createdAt) > 0 && Number(body.createdAt) <= Date.now()
      ? Number(body.createdAt) : Date.now();
    if (!text) return err('Nothing to save.', 400);

    const count = await env.DB.prepare(`SELECT COUNT(*) AS n FROM prayers WHERE user_id = ?`).bind(user.id).first();
    if (count.n >= MAX_SAVED) return err(`You can save up to ${MAX_SAVED} prayers. Remove some to save more.`, 409);

    const id = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO prayers (id, user_id, topic, text, word, verse_ids, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind(id, user.id, topic, text, word, JSON.stringify(verseIds), createdAt).run();
    return json({ prayer: { id, topic, text, word, createdAt, verses: expandVerses(verseIds) } }, 201);
  }

  if (request.method === 'DELETE' && idFromPath) {
    await env.DB.prepare(`DELETE FROM prayers WHERE id = ? AND user_id = ?`).bind(idFromPath, user.id).run();
    return json({ ok: true });
  }

  return err('Method not allowed', 405);
}

function safeParse(s) {
  try { const v = JSON.parse(s); return Array.isArray(v) ? v : []; } catch { return []; }
}

// ───────────────────────── prayer + verses ─────────────────────────

function keywordVerses(topic) {
  const words = topic.toLowerCase().match(/[a-z]{4,}/g) || [];
  const stems = words.map(w => w.slice(0, 5));
  const scored = VERSES.map(v => {
    const themes = v.themes.split(' ');
    let score = 0;
    for (const s of stems) for (const t of themes) if (t.startsWith(s) || s.startsWith(t.slice(0, 5))) score++;
    return { id: v.id, score };
  }).filter(x => x.score > 0);
  scored.sort((a, b) => b.score - a.score);
  return scored.map(x => x.id);
}

async function pickVerses(env, topic) {
  const catalog = VERSES.map(v => `${v.id}: ${v.themes}`).join('\n');
  let chosen = [];
  try {
    const result = await env.AI.run(MODEL, {
      messages: [
        {
          role: 'system',
          content: 'You match prayer requests to Bible passages. From the catalog, choose the 3 passage IDs ' +
            'whose themes best fit the request. Reply with only the 3 IDs separated by commas, nothing else.',
        },
        { role: 'user', content: `Catalog (id: themes):\n${catalog}\n\nPrayer request: ${topic}` },
      ],
      max_tokens: 40,
      temperature: 0.2,
    });
    chosen = (String(result.response || '').match(/[a-z0-9]+_[a-z0-9]+/gi) || [])
      .map(s => s.toLowerCase()).filter(id => VERSE_BY_ID.has(id));
  } catch (e) {
    console.warn('Verse selection fell back to keywords:', e.message);
  }
  const ids = [...new Set([...chosen, ...keywordVerses(topic), ...DEFAULT_VERSES])].slice(0, 3);
  return ids;
}

async function askPriest(env, task, request, maxTokens, temperature) {
  const result = await env.AI.run(MODEL, {
    messages: [
      { role: 'system', content: PERSONA + '\n\n' + task },
      { role: 'user', content: request },
    ],
    max_tokens: maxTokens,
    temperature,
  });
  return String(result.response || '').replace(/\*\*/g, '').trim();
}

// The prayer must open with an address to God and close with Amen; trim anything around it.
function cleanPrayer(text) {
  const start = text.search(/\b(Lord|Heavenly Father|Father God|Dear God|Dear Lord|Gracious God|Loving God|Father),/);
  if (start < 0) return null;
  let prayer = text.slice(start);
  const amen = prayer.search(/\bAmen\b[.!]?/);
  if (amen >= 0) prayer = prayer.slice(0, amen) + 'Amen.';
  return prayer.trim();
}

function cleanIntro(text) {
  let intro = text.replace(/^["“]|["”]$/g, '').trim().split(/\n\s*\n/)[0].replace(/\s+/g, ' ').trim();
  intro = intro.replace(/:\s*["“].*$/, '.').replace(/:$/, '.');
  const prayerStart = intro.search(/\n\s*(Lord|Heavenly Father|Father God|Dear God|Dear Lord),/);
  if (prayerStart > 0) intro = intro.slice(0, prayerStart).trim();
  const sentences = intro.match(/[^.!?]+[.!?]+["”]?/g) || [intro];
  intro = sentences.slice(0, 2).map(x => x.trim()).join(' ');
  return /^my child/i.test(intro) ? intro : '';
}

async function generatePrayer(env, topic, { request, introTask = INTRO_TASK, prayerTask = PRAYER_TASK } = {}) {
  request = request || 'I would like you to generate me a prayer for: ' + topic;
  const [introRaw, prayerRaw] = await Promise.all([
    askPriest(env, introTask, request, 90, 0.7).catch(() => ''),
    askPriest(env, prayerTask, request, 560, 0.8),
  ]);
  let prayer = cleanPrayer(prayerRaw);
  if (!prayer) prayer = cleanPrayer(await askPriest(env, prayerTask, request, 560, 0.6)) || prayerRaw;
  return { word: cleanIntro(introRaw), prayer };
}

async function handlePrayer(request, env) {
  if (request.method !== 'POST') return err('Method not allowed', 405);
  const body = await readJson(request);
  const topic = String(body.topic || '').trim().slice(0, MAX_TOPIC);
  if (!topic) return err('Please describe what you would like to pray about.', 400);

  try {
    const [{ word, prayer }, verseIds] = await Promise.all([generatePrayer(env, topic), pickVerses(env, topic)]);
    if (!prayer) return err('Prayer generation failed. Please try again.', 502);
    await recordHistory(request, env, topic);
    return json({ word, prayer, verses: expandVerses(verseIds), translation: 'World English Bible' });
  } catch (e) {
    console.error('Workers AI error', e);
    const limited = /limit|quota|neuron|429/i.test(String(e && e.message));
    return err(
      limited ? 'Almighty has reached today’s prayer limit. Please try again tomorrow.'
              : 'Prayer generation failed. Please try again.',
      limited ? 429 : 502
    );
  }
}

// ───────────────────────── personalisation ─────────────────────────

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function aiErrorResponse(e) {
  console.error('Workers AI error', e);
  const limited = /limit|quota|neuron|429/i.test(String(e && e.message));
  return err(
    limited ? 'Almighty has reached today’s prayer limit. Please try again tomorrow.' : 'Prayer generation failed. Please try again.',
    limited ? 429 : 502
  );
}

// Remember what a signed-in user prays about, only if they have opted in.
async function recordHistory(request, env, topic) {
  try {
    const user = await currentUser(request, env);
    if (!user || !user.personalize) return;
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO prayer_history (user_id, topic, created_at) VALUES (?, ?, ?)`).bind(user.id, topic, Date.now()),
      env.DB.prepare(`DELETE FROM prayer_history WHERE user_id = ? AND created_at < ?`).bind(user.id, Date.now() - 60 * 86400_000),
    ]);
  } catch (e) {
    console.warn('History not recorded:', e.message);
  }
}

// Accept the visitor's local date only if it is plausibly "today" somewhere on Earth.
function localDate(url) {
  const date = url.searchParams.get('date') || '';
  const hour = Math.min(23, Math.max(0, parseInt(url.searchParams.get('hour') || '12', 10) || 0));
  if (!ISO_DATE.test(date)) return null;
  const t = Date.parse(date + 'T00:00:00Z');
  if (!Number.isFinite(t) || Math.abs(t - Date.now()) > 2.2 * 86400_000) return null;
  return { date, hour };
}

function formatDue(date) {
  if (!date) return '';
  return new Date(date + 'T00:00:00Z').toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
}

const PART_THEMES = {
  morning: 'morning new day dedication guidance',
  afternoon: 'strength work perseverance peace',
  evening: 'evening reflection gratitude peace',
  night: 'evening night rest sleep peace protection',
};
const SEASON_THEMES = {
  Advent: 'hope waiting new beginnings',
  Christmas: 'love of god joy gratitude',
  Lent: 'repentance forgiveness renewal',
  'Holy Week': 'redemption love of god forgiveness',
  Easter: 'eternal life hope joy',
  'Ordinary Time': 'faith trust',
};

async function momentPrayer(env, date, hour, day) {
  const part = partOfDay(hour);
  const key = `${PRAYER_VERSION}|${date}|${part}`;
  const cached = await env.DB.prepare(`SELECT word, prayer, verse_ids FROM moment_prayers WHERE key = ?`).bind(key).first();
  if (cached) return { word: cached.word, prayer: cached.prayer, verses: expandVerses(safeParse(cached.verse_ids)) };

  const occasion = `this ${day.weekday} ${part}` + (day.feast ? `, the feast of ${day.feast},` : '') + ` in ${seasonPhrase(day.season)}`;
  const request = `It is ${occasion}. I would like you to generate me a ${part} prayer for today.`;
  const [{ word, prayer }, verseIds] = await Promise.all([
    generatePrayer(env, occasion, { request, introTask: MOMENT_INTRO_TASK }),
    pickVerses(env, `${PART_THEMES[part]} ${SEASON_THEMES[day.season] || ''}`),
  ]);
  if (!prayer) throw new Error('Empty prayer');
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO moment_prayers (key, word, prayer, verse_ids, created_at) VALUES (?, ?, ?, ?, ?)`)
      .bind(key, word, prayer, JSON.stringify(verseIds), Date.now()),
    env.DB.prepare(`DELETE FROM moment_prayers WHERE created_at < ?`).bind(Date.now() - 4 * 86400_000),
  ]);
  return { word, prayer, verses: expandVerses(verseIds) };
}

async function personalPrayer(env, user, date, hour, day, intentions, topics, refresh) {
  const basis = await sha256(JSON.stringify([PRAYER_VERSION, intentions.map(i => [i.text, i.due_date]), topics]));
  if (!refresh) {
    const cached = await env.DB.prepare(`SELECT basis, word, prayer, verse_ids FROM daily_prayers WHERE user_id = ? AND date = ?`)
      .bind(user.id, date).first();
    if (cached && cached.basis === basis) {
      return { word: cached.word, prayer: cached.prayer, verses: expandVerses(safeParse(cached.verse_ids)) };
    }
  }
  const lines = [];
  if (intentions.length) {
    lines.push('Please pray with me today for these intentions of mine:');
    intentions.forEach((i, n) => lines.push(`${n + 1}. ${i.text}${i.due_date ? ` (on ${formatDue(i.due_date)})` : ''}`));
  }
  if (topics.length) lines.push(`Lately I have also been praying about: ${topics.join('; ')}.`);
  lines.push(`It is ${day.weekday} ${partOfDay(hour)}${day.feast ? `, the feast of ${day.feast}` : ''}, in ${seasonPhrase(day.season)}.`);
  lines.push('I would like you to generate me a prayer for today that brings all of this to God.');
  const request = lines.join('\n');
  const verseTopic = [...intentions.map(i => i.text), ...topics].join(' ');

  const [{ word, prayer }, verseIds] = await Promise.all([
    generatePrayer(env, verseTopic, { request, introTask: INTENTIONS_INTRO_TASK }),
    pickVerses(env, verseTopic),
  ]);
  if (!prayer) throw new Error('Empty prayer');
  await env.DB.prepare(
    `INSERT INTO daily_prayers (user_id, date, basis, word, prayer, verse_ids, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, date) DO UPDATE SET basis = excluded.basis, word = excluded.word, prayer = excluded.prayer,
       verse_ids = excluded.verse_ids, created_at = excluded.created_at`
  ).bind(user.id, date, basis, word, prayer, JSON.stringify(verseIds), Date.now()).run();
  return { word, prayer, verses: expandVerses(verseIds) };
}

async function handleToday(request, env, url) {
  const when = localDate(url);
  if (!when) return err('Please send your local date.', 400);
  const { date, hour } = when;
  const day = churchDay(date);
  await ensureSchema(env.DB);
  const user = await currentUser(request, env);
  const context = { date, weekday: day.weekday, season: day.season, feast: day.feast, partOfDay: partOfDay(hour) };

  let intentions = [], topics = [], followUps = [];
  if (user) {
    intentions = (await env.DB.prepare(
      `SELECT id, text, due_date FROM intentions WHERE user_id = ? AND status = 'active' ORDER BY created_at ASC LIMIT 12`
    ).bind(user.id).all()).results;
    followUps = intentions
      .filter(i => i.due_date && i.due_date < date)
      .slice(0, 3);
    if (followUps.length) {
      const ids = followUps.map(i => i.id);
      const rows = (await env.DB.prepare(
        `SELECT id FROM intentions WHERE user_id = ? AND followed_up = 0 AND id IN (${ids.map(() => '?').join(',')})`
      ).bind(user.id, ...ids).all()).results.map(r => r.id);
      followUps = followUps.filter(i => rows.includes(i.id));
    }
    if (user.personalize) {
      topics = (await env.DB.prepare(
        `SELECT topic FROM prayer_history WHERE user_id = ? AND created_at > ? ORDER BY created_at DESC LIMIT 8`
      ).bind(user.id, Date.now() - 21 * 86400_000).all()).results.map(r => r.topic.slice(0, 120));
      topics = [...new Set(topics)];
    }
  }

  try {
    const personal = intentions.length > 0 || topics.length > 0;
    const result = personal
      ? await personalPrayer(env, user, date, hour, day, intentions, topics, url.searchParams.get('refresh') === '1')
      : await momentPrayer(env, date, hour, day);
    return json({
      kind: personal ? 'personal' : 'moment',
      context,
      intentions: intentions.map(i => ({ id: i.id, text: i.text })),
      usesHistory: topics.length > 0,
      followUps: followUps.map(i => ({ id: i.id, text: i.text, dueDate: i.due_date, dueLabel: formatDue(i.due_date) })),
      ...result,
    });
  } catch (e) {
    return aiErrorResponse(e);
  }
}

const MAX_INTENTIONS = 30;

async function handleIntentions(request, env, idFromPath) {
  const user = await currentUser(request, env);
  if (!user) return err('Please sign in to keep prayer intentions.', 401);
  const now = Date.now();

  if (request.method === 'GET' && !idFromPath) {
    const { results } = await env.DB.prepare(
      `SELECT id, text, due_date, status, created_at FROM intentions WHERE user_id = ?
       ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, created_at DESC LIMIT 100`
    ).bind(user.id).all();
    return json({
      personalize: user.personalize,
      intentions: results.map(r => ({ id: r.id, text: r.text, dueDate: r.due_date, status: r.status, createdAt: r.created_at })),
    });
  }

  const body = request.method === 'GET' || request.method === 'DELETE' ? {} : await readJson(request);
  const cleanText = v => String(v || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  const cleanDue = v => (v && ISO_DATE.test(String(v)) ? String(v) : null);

  if (request.method === 'POST' && !idFromPath) {
    const text = cleanText(body.text);
    if (!text) return err('Write a few words about what or who you are praying for.', 400);
    const { n } = await env.DB.prepare(`SELECT COUNT(*) AS n FROM intentions WHERE user_id = ? AND status = 'active'`).bind(user.id).first();
    if (n >= MAX_INTENTIONS) return err(`You can keep up to ${MAX_INTENTIONS} active intentions.`, 409);
    const id = crypto.randomUUID();
    const due = cleanDue(body.dueDate);
    await env.DB.prepare(
      `INSERT INTO intentions (id, user_id, text, due_date, status, followed_up, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', 0, ?, ?)`
    ).bind(id, user.id, text, due, now, now).run();
    return json({ intention: { id, text, dueDate: due, status: 'active', createdAt: now } }, 201);
  }

  if (request.method === 'PATCH' && idFromPath) {
    const sets = [], vals = [];
    if ('text' in body) { const t = cleanText(body.text); if (!t) return err('Intention cannot be empty.', 400); sets.push('text = ?'); vals.push(t); }
    if ('dueDate' in body) { sets.push('due_date = ?', 'followed_up = 0'); vals.push(cleanDue(body.dueDate)); }
    if ('status' in body) {
      if (!['active', 'answered'].includes(body.status)) return err('Unknown status.', 400);
      sets.push('status = ?'); vals.push(body.status);
    }
    if (body.followedUp) sets.push('followed_up = 1');
    if (!sets.length) return err('Nothing to change.', 400);
    sets.push('updated_at = ?'); vals.push(now);
    await env.DB.prepare(`UPDATE intentions SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`)
      .bind(...vals, idFromPath, user.id).run();
    return json({ ok: true });
  }

  if (request.method === 'DELETE' && idFromPath) {
    await env.DB.prepare(`DELETE FROM intentions WHERE id = ? AND user_id = ?`).bind(idFromPath, user.id).run();
    return json({ ok: true });
  }
  return err('Method not allowed', 405);
}

async function handleSettings(request, env) {
  const user = await currentUser(request, env);
  if (!user) return err('Please sign in first.', 401);
  if (request.method === 'GET') return json({ personalize: user.personalize });
  if (request.method === 'PUT') {
    const { personalize } = await readJson(request);
    const on = personalize ? 1 : 0;
    const stmts = [env.DB.prepare(`UPDATE users SET personalize = ? WHERE id = ?`).bind(on, user.id)];
    if (!on) {
      stmts.push(env.DB.prepare(`DELETE FROM prayer_history WHERE user_id = ?`).bind(user.id));
      stmts.push(env.DB.prepare(`DELETE FROM daily_prayers WHERE user_id = ?`).bind(user.id));
    }
    await env.DB.batch(stmts);
    return json({ personalize: !!on });
  }
  return err('Method not allowed', 405);
}

// ───────────────────────── prayer groups ─────────────────────────

const GROUP_CTX = {
  json, err, readJson, currentUser, sha256, expandVerses, safeParse, pickVerses, generatePrayer, aiErrorResponse,
  churchDay, seasonPhrase, partOfDay,
};

// ───────────────────────── router ─────────────────────────

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    // Send www and the workers.dev address to the main domain (pages only; API calls are left alone)
    const canonical = env.CANONICAL_HOST;
    if (canonical && url.hostname !== canonical && !path.startsWith('/api/') && (request.method === 'GET' || request.method === 'HEAD')) {
      url.hostname = canonical;
      url.protocol = 'https:';
      url.port = '';
      return Response.redirect(url.toString(), 301);
    }

    if (path === '/ads.txt') {
      const pub = String(env.ADSENSE_CLIENT || '').replace(/^ca-/, '');
      if (!pub) return new Response('', { status: 404 });
      return new Response(`google.com, ${pub}, DIRECT, f08c47fec0942fa0\n`, {
        headers: { 'Content-Type': 'text/plain' },
      });
    }

    if (!path.startsWith('/api/')) return env.ASSETS.fetch(request);

    if (request.method !== 'GET' && !sameOrigin(request)) return err('Forbidden', 403);

    try {
      if (path === '/api/config') {
        return json({
          googleClientId: env.GOOGLE_CLIENT_ID || '',
          adsenseClient: env.ADSENSE_CLIENT || '',
          adsenseSlot: env.ADSENSE_SLOT || '',
        });
      }
      if (path === '/api/prayer') return handlePrayer(request, env);
      if (path === '/api/auth/google') return await handleGoogleAuth(request, env);
      if (path === '/api/me' && request.method === 'GET') return json({ user: await currentUser(request, env) });
      if (path === '/api/me' && request.method === 'DELETE') return await handleDeleteAccount(request, env);
      if (path === '/api/logout') return await handleLogout(request, env);
      if (path === '/api/prayers') return await handlePrayers(request, env, null);
      if (path === '/api/today' && request.method === 'GET') return await handleToday(request, env, url);
      if (path === '/api/intentions') return await handleIntentions(request, env, null);
      const im = path.match(/^\/api\/intentions\/([0-9a-f-]{36})$/);
      if (im) return await handleIntentions(request, env, im[1]);
      if (path === '/api/settings') return await handleSettings(request, env);
      if (path === '/api/groups' || path.startsWith('/api/groups/')) return await handleGroups(request, env, url, GROUP_CTX);
      const m = path.match(/^\/api\/prayers\/([0-9a-f-]{36})$/);
      if (m) return await handlePrayers(request, env, m[1]);
      return err('Not found', 404);
    } catch (e) {
      console.error('Unhandled error', path, e);
      return err('Something went wrong. Please try again.', 500);
    }
  },
};
