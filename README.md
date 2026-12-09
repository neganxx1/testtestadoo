# EVUFLIX

Built by Olivia — https://discord.gg/ojailbreaks

EVUFLIX is a film and series catalogue with a cinematic welcome page, accounts,
viewer profiles, subtitles and in-browser playback. Playback runs from a local
Node.js service: the server resolves a source, prepares H.264/AAC HLS with
FFmpeg, and the page plays it through HLS.js. No external player is installed.

- **Front end:** plain HTML, CSS and JavaScript. Hash routing, no build step.
- **Local service:** Node.js 20+ HTTP server (`server.cjs`) with `torrent-stream`
  and `ffmpeg-static`.
- **Cloud:** optional Supabase Auth + profile state, Cloudflare Turnstile.
- **Deploy:** static front end and a small account API on Vercel; playback stays local.

## Start locally

Double-click `serve.bat`, or:

```text
npm install
npm start
```

Open http://localhost:3000/ . Node.js 20 or newer is required. The launcher
installs dependencies on first run. Keep the window open while watching; Ctrl+C
stops the service and releases playback sessions.

The server binds to `127.0.0.1` by default. `PORT` changes the port and
`NOVA_HOST` changes the bind address. Copy `.env.example` to `.env` for accounts
and Cloudflare; `.env` is ignored by Git.

## Deploy to Vercel

The repository is ready to import as a Vercel project. Nothing is compiled: the
front end is static, `api/index.cjs` is the only serverless function, and every
icon is an inline SVG in `index.html` (no image requests, no CDN).

### 1. GitHub

Create an empty repository, then upload the project **without** these local
items — they are ignored by `.gitignore` and `.vercelignore`:

```text
node_modules/  .nova-cache/  .env  AGENTS.md  *.log  .vercel/
```

GitHub web upload drops dotfiles in some browsers. If `.gitignore` does not
appear, add it afterwards with **Add file → Create new file** named
`.gitignore`.

### 2. Vercel

1. **Add New → Project → Import Git Repository**, pick the repository.
2. Framework preset **Other**, build command **empty**, output directory
   **empty**, root directory **as-is**.
3. Deploy. The first deployment works even before any environment variable:
   catalogue, artwork, welcome page, profiles UI and search are all static.

### 3. Environment variables (accounts)

Add these in **Settings → Environment Variables**, then **Redeploy**:

| Key | Value |
| --- | --- |
| `EVUFLIX_APP_URL` | `https://<your-project>.vercel.app` |
| `SUPABASE_URL` | `https://<project>.supabase.co` |
| `SUPABASE_PUBLISHABLE_KEY` | publishable (anon) key |
| `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY` | optional, when enabled |
| `SUPABASE_CAPTCHA_ENABLED` | `true` only after enabling Turnstile in Supabase |
| `EVUFLIX_REQUIRE_LOGIN` | `true` to require an account, omit for open browsing |

Without Supabase values the site runs in open mode: no sign-in, no cloud
profiles, everything else works. With them, `api/index.cjs` serves accounts,
cloud state, profiles, the saved catalogue, artwork and subtitle discovery.

4. In Supabase **Authentication → URL Configuration**, set the Site URL to the
   Vercel address and add `https://<your-project>.vercel.app/auth/google/callback`.

`vercel.json` routes `/api/*` to the function, blocks source files
(`*.cjs`, `*.md`, `*.sql`, `*.bat`, `.env`, `package.json`) from being served,
sets cache headers per asset type, and falls back to `index.html` for every
route so `#/browse` deep links always load.

Verify the deployment:

```text
https://<your-project>.vercel.app/api/health
→ {"service":"EVUFLIX","mode":"vercel","engine":false,"capacity":0}
```

**Playback is local-only.** A serverless function has no persistent disk, no
BitTorrent swarm and no long conversion window, so `/api/sources`, `/api/play`
and `/api/session` return a clear message on Vercel. The hosted site covers the
welcome page, catalogue, search, My List, sign-in and profiles; `serve.bat` on
the owner's computer covers playback. Opening the player on the hosted link
shows that instruction instead of an error. This split is intentional.

## Environment variables

| Key | Purpose |
| --- | --- |
| `EVUFLIX_APP_URL` | Public origin used for cookies, OAuth redirects and origin checks. HTTPS outside localhost. |
| `EVUFLIX_REQUIRE_LOGIN` | `true` requires an account before using playback endpoints. |
| `SUPABASE_URL` / `SUPABASE_PUBLISHABLE_KEY` | Enables Supabase Auth and private profile rows. No service-role key is used. |
| `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY` | Cloudflare Turnstile for sign-in. The site key is public. |
| `SUPABASE_CAPTCHA_ENABLED` | `true` when Supabase validates Turnstile itself. |
| `PORT` / `NOVA_HOST` | Local service port and bind address. |
| `NOVA_PROVIDERS` | Comma-separated provider bases queried in parallel and merged. Defaults to three Torrentio edges. |
| `NOVA_PROVIDER_MANIFEST` | Single-provider override (receives a full manifest URL). Ignored when `NOVA_PROVIDERS` is set. |
| `NOVA_METADATA_MIRRORS` | `.torrent` metadata mirrors. Defaults to itorrents.net and itorrents.org. |
| `EVUFLIX_SUBTITLE_PROVIDER` | Subtitle provider base (defaults to OpenSubtitles v3). |

The legacy standalone Google/SMTP mode is used only when `SUPABASE_URL` is
absent. Details and current service status: [AUTH-SETUP.md](AUTH-SETUP.md).

## Project layout

```text
index.html                 single-page shell, hash routes
assets/css/                base, catalogue, welcome and profile styles
assets/js/                 catalogue, player, auth, profiles, subtitles
assets/images/             welcome artwork and local images
vendor/hls.min.js          committed HLS.js build (no CDN dependency)
server.cjs                 local HTTP service and playback pipeline
api/index.cjs              Vercel serverless API (accounts, catalogue, artwork)
auth-service.cjs           legacy standalone auth (Google + SMTP)
supabase-service.cjs       Supabase Auth, profiles, cloud state
artwork-service.cjs        exact-identity artwork resolver
subtitle-service.cjs       subtitle discovery and download
http-utils.cjs             shared JSON, body and identifier helpers
supabase/schema.sql        catalogue and account tables
supabase/profiles.sql      viewer profile migration
tests/                     Node test suite and isolated browser fixtures
tools/                     local library scan, TV shelf build, Turnstile setup
```

## Playback notes

- Output caps: 480p, 720p, 1080p, 2160p. The source is never enlarged; 720p is
  the lighter default.
- Two concurrent conversions are allowed. Sessions and their cache are removed
  after closing the player or two minutes without requests.
- Temporary files live in `.nova-cache/` and are deleted on session end. If less
  than 1 GB of free disk remains, preparation stops with a visible error.
- HLS uses two-second segments. Seeking is limited to segments already prepared;
  changing source starts a new conversion.
- Subtitle discovery prefers Arabic, exposes every returned language and release,
  and always allows a local SRT/VTT file.
- Playback shortcuts: `Space`/`K` play-pause, arrows skip 10 s, `M` mute,
  `F` fullscreen, `C` subtitles, `Escape` closes the active panel.

A catalogue entry does not guarantee a reachable source. Peers, trackers,
release completeness, provider metadata and network speed decide what loads.

## Tests

```text
npm test
npm run check
```

The suite covers HTTP ranges, session tokens, the real FFmpeg HLS pipeline with
a generated clip, provider ranking, subtitle conversion, auth validation,
cross-origin rejection and profile isolation. Isolated browser fixtures:

```text
node tests/preview-player.cjs     # http://127.0.0.1:3133/
node tests/preview-profiles.cjs   # http://127.0.0.1:3136/
```

The fixtures use in-memory data and never touch the real account.

## Attribution

Built by Olivia — https://discord.gg/ojailbreaks
