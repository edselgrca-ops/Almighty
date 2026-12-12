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
//   GET    /ads.txt             AdSense authorised-seller file (from ADSENSE_CLIENT)

import { VERSES } from './verses.js';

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

const PRAYER_TASK =
  'Write the prayer for them to pray in their own voice (first person "I"), 130 to 180 words, with your warmth and fatherly ' +
  'gentleness. Begin with "Lord," or "Heavenly Father," or "Father God," and end with "Amen." Do not quote or cite Bible verses. ' +
  'Output only the prayer itself: no greeting to them, no title, no notes.';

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
  ]);
  const { results: cols } = await db.prepare(`PRAGMA table_info(prayers)`).all();
  if (!cols.some(c => c.name === 'word')) {
    await db.prepare(`ALTER TABLE prayers ADD COLUMN word TEXT NOT NULL DEFAULT ''`).run();
  }
  schemaReady = true;
}

async function currentUser(request, env) {
  const token = getCookie(request, 'sid');
  if (!token) return null;
  await ensureSchema(env.DB);
  const row = await env.DB.prepare(
    `SELECT u.id, u.email, u.name, u.picture, s.expires_at FROM sessions s
     JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`
  ).bind(await sha256(token)).first();
  if (!row || row.expires_at < Date.now()) return null;
  return { id: row.id, email: row.email, name: row.name, picture: row.picture };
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
    env.DB.prepare(`DELETE FROM prayers WHERE user_id = ?`).bind(user.id),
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

async function askPriest(env, task, topic, maxTokens, temperature) {
  const result = await env.AI.run(MODEL, {
    messages: [
      { role: 'system', content: PERSONA + '\n\n' + task },
      { role: 'user', content: 'I would like you to generate me a prayer for: ' + topic },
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
  let intro = text.replace(/^["“]|["”]$/g, '').trim();
  const prayerStart = intro.search(/\n\s*(Lord|Heavenly Father|Father God|Dear God|Dear Lord),/);
  if (prayerStart > 0) intro = intro.slice(0, prayerStart).trim();
  const sentences = intro.match(/[^.!?]+[.!?]+["”]?/g) || [intro];
  intro = sentences.slice(0, 2).map(x => x.trim()).join(' ');
  return /^my child/i.test(intro) ? intro : '';
}

async function generatePrayer(env, topic) {
  const [introRaw, prayerRaw] = await Promise.all([
    askPriest(env, INTRO_TASK, topic, 90, 0.7).catch(() => ''),
    askPriest(env, PRAYER_TASK, topic, 420, 0.8),
  ]);
  let prayer = cleanPrayer(prayerRaw);
  if (!prayer) prayer = cleanPrayer(await askPriest(env, PRAYER_TASK, topic, 420, 0.6)) || prayerRaw;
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
      const m = path.match(/^\/api\/prayers\/([0-9a-f-]{36})$/);
      if (m) return await handlePrayers(request, env, m[1]);
      return err('Not found', 404);
    } catch (e) {
      console.error('Unhandled error', path, e);
      return err('Something went wrong. Please try again.', 500);
    }
  },
};
