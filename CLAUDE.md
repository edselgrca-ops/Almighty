# CLAUDE.md

Guidance for Claude when working in this repository.

## What this is

Almighty is a Christian prayer site. A visitor describes what's on their heart; the site returns a reply from a warm, fatherly priest character: one or two lines addressed "My child, …", then a prayer for them to pray in their own voice, and 3 related Bible verses. Signed-in users (Google) can save prayers and see them on any device.

The home page opens with a ready "prayer for today": for everyone it fits the time of day and the Church calendar; for signed-in users with intentions (and, if they opt in, their recent prayer topics) it prays for those. Page copy speaks in the voice of God the Father to the visitor ("Tell Me what's in your heart, and let Me be with you in prayer"; Me/My capitalised); keep functional labels (Save, Copy, settings, account) plain. Home order below the hero: follow-ups for dated intentions whose date has passed, the one-tap "How is your heart today?" check-in, an "Add your intentions" box (quick-add form when signed in, sign-in prompt otherwise), then the prayer for today.

**Privacy principle:** personalisation only ever uses what the person has told Almighty (intentions, or prayer history if they switch it on). Never infer or collect anything else, and never use this data for ads.

**Live URL:** https://almightyprayer.faith (custom domain on the Cloudflare Worker named `almighty`; also reachable at https://almighty.edselgrca.workers.dev).

## Deployment

Pushing to `main` deploys automatically (Cloudflare Workers Builds runs `wrangler deploy`). After a push, wait ~1 minute and check the live site. Build logs: Cloudflare dashboard → Workers & Pages → almighty → Deployments → View build history.

The `name` in `wrangler.jsonc` must stay `almighty` (it must match the Worker name in Cloudflare).

## Layout

- `public/index.html`: the whole front end (single page, inline CSS/JS, hash routing: `#home`, `#pray`, `#categories`, `#intentions`, `#group`, `#saved`). Light and dark mode via CSS variables; bottom tab bar under 640px.
- `public/privacy.html`: privacy page (served at `/privacy`).
- `public/img/`: praying-hands-with-rosary engraving shown above the home heading (`praying-hands-480/800.webp`, cropped from the owner's transparent PNG) and `og-image.jpg` (1200×630 share preview).
- `src/worker.js`: serves `public/` and the API.
- `src/calendar.js`: liturgical season and notable feasts for a date (Easter computus, Advent, fixed and movable feasts), and part of day.
- `src/verses.js`: generated. 95 themed passages from the World English Bible (public domain), with "Yahweh" rendered as "the LORD". Regenerate with `tools/build_verses.py <WEB json dir> src/verses.js` (source: github.com/TehShrike/world-english-bible). Never let the AI write verse text; it only picks IDs.
- `wrangler.jsonc`: bindings and public settings.

## API (src/worker.js)

| Route | Purpose |
|---|---|
| `POST /api/prayer` `{topic}` → `{word, prayer, verses}` | Workers AI (`@cf/meta/llama-3.1-8b-instruct-fast`) uses a warm, fatherly priest persona (`PERSONA`) in two parallel calls: a short intro of at most 40 words (`INTRO_TASK`, must start "My child,") and the prayer (`PRAYER_TASK`: 190–240 words in a fresh, modern voice, shaped as own it → trust → look forward, with honest hope and no promised outcomes; bump `PRAYER_VERSION` when changing it so cached daily prayers refresh; trimmed to "Lord…Amen." by `cleanPrayer`, retried once if malformed); a third call picks 3 verse IDs, with keyword and default fallbacks. The prompt forbids claiming to hear confession or give absolution, and directs anyone mentioning self-harm or danger to emergency help |
| `GET /api/config` | Google client ID and AdSense settings for the page |
| `POST /api/auth/google` `{credential}` | Verifies the Google ID token (RS256 against Google JWKS, aud/iss/exp) and sets an HttpOnly `sid` session cookie (30 days) |
| `GET /api/me`, `DELETE /api/me` | Current user; delete account and all data |
| `POST /api/logout` | End session |
| `GET/POST /api/prayers`, `DELETE /api/prayers/:id` | Saved prayers (max 500 per user) |
| `GET /api/today?date=YYYY-MM-DD&hour=H[&refresh=1]` | Prayer for today. Personal if the user has active intentions or opted-in history (cached per user per date in `daily_prayers`, regenerated when the basis changes or on refresh); otherwise a "moment" prayer shared by everyone, cached per local date + part of day in `moment_prayers`. Also returns follow-ups for dated intentions whose date has passed |
| `GET/POST /api/intentions`, `PATCH/DELETE /api/intentions/:id` | Intentions (text ≤200, optional due date, status active/answered, `followedUp`; max 30 active) |
| `/api/groups…` | Prayer groups (`src/groups.js`): private groups joined by invite link `/?join=CODE#group`, a shared prayer list with once-a-day "I prayed" per person, today's Rosary and a leader-run 9-day novena, and a group prayer for today (cached per group per date in `group_prayers`). Members only; see the route list at the top of `src/groups.js` |
| `GET/PUT /api/settings` `{personalize}` | Opt-in for prayer history; turning off deletes `prayer_history` and cached daily prayers |
| `GET /ads.txt` | Built from `ADSENSE_CLIENT` |

Non-GET API requests must come from the same origin (checked via the `Origin` header).

## Data (Cloudflare D1 `almighty-db`, binding `DB`)

Tables `users` (incl. `personalize`), `sessions` (stores SHA-256 of the session token), `prayers` (includes the priest's `word`), `intentions`, `daily_prayers`, `moment_prayers`, `prayer_history` (only written when `personalize` is on; kept 60 days), and the group tables `groups`, `group_members`, `group_intentions`, `group_prayed`, `group_prayers` (defined in `src/groups.js` as `GROUP_SCHEMA`) are created automatically by `ensureSchema()`; there are no migration files. Change the schema with `CREATE ... IF NOT EXISTS` / additive `ALTER` statements in `ensureSchema()`.

## Settings (`wrangler.jsonc` → `vars`)

- `GOOGLE_CLIENT_ID`: Google OAuth web client. New site addresses must be added as Authorised JavaScript origins in Google Cloud Console (Google Auth Platform → Clients).
- `CANONICAL_HOST`: `almightyprayer.faith`. Page requests on any other host (www, workers.dev) get a 301 to it; `/api/*` is not redirected. This needs `assets.run_worker_first: true` so the Worker sees page requests before static files are served.
- `ADSENSE_CLIENT` (e.g. `ca-pub-…`) and optional `ADSENSE_SLOT`. Empty = no ads. `?ads=preview` shows placeholder ad boxes.

## Local testing

`npx wrangler dev --local` serves the site with a local D1. Workers AI needs a Cloudflare login (`--remote`) or a mock binding.

## Planned

Rate limiting on `/api/prayer`; home-screen app (PWA) with daily reminder notifications; "how to pray" guides; Sign in with Apple (needs Apple Developer membership); AdSense once the custom domain is live.
