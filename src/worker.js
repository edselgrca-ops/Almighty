// Almighty — serves the website from /public and generates prayers at /api/prayer
// using Cloudflare Workers AI (no external API key needed).

const MODEL = '@cf/meta/llama-3.1-8b-instruct-fast';

const SYSTEM_PROMPT =
  'You write contemporary, heartfelt Christian prayers. ' +
  'Warm, personal, conversational, first person. 130 to 180 words. ' +
  'Begin with "Lord," or "Heavenly Father," or "Father God," and end with "Amen." ' +
  'Output only the prayer, with no title, notes or explanation.';

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function handlePrayer(request, env) {
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  // Only accept calls from this same site
  const origin = request.headers.get('Origin');
  if (origin && origin !== new URL(request.url).origin) return json({ error: 'Forbidden' }, 403);

  let topic = '';
  try {
    topic = String((await request.json()).topic || '');
  } catch {}
  topic = topic.trim().slice(0, 300);
  if (!topic) return json({ error: 'Please describe what you would like to pray about.' }, 400);

  try {
    const result = await env.AI.run(MODEL, {
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: 'Write a prayer about: ' + topic },
      ],
      max_tokens: 400,
      temperature: 0.8,
    });
    const prayer = String(result.response || '').trim();
    if (!prayer) return json({ error: 'Empty response' }, 502);
    return json({ prayer });
  } catch (e) {
    console.error('Workers AI error', e);
    return json({ error: 'Prayer generation failed. Please try again.' }, 502);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/prayer') return handlePrayer(request, env);
    return env.ASSETS.fetch(request);
  },
};
