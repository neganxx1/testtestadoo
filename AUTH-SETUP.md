# EVUFLIX accounts — active Supabase integration

Built by Olivia — https://discord.gg/ojailbreaks

## Connected and verified

Project: EVU CORE (`ibqktdcqnddxoitailqu`), Free plan.
The paused project was restored and is ACTIVE_HEALTHY. The local .env connects
using its publishable key; no service-role key is used or exposed.

- Supabase Google provider is enabled, and its authorize endpoint redirects to
  accounts.google.com. A real signed-in account and Google identity were observed.
- evuflix_accounts stores each account's watchlist, progress, likes, selected
  profile and player/subtitle preferences. Existing browser data imports on
  first sign-in when no cloud row exists. Cloud data then hydrates the browser.
- evuflix_catalogue contains the 649-title metadata snapshot. The app can read
  it through /api/catalogue, while online discovery still uses Cinemeta.
- RLS is enabled on both tables. Private rows are restricted by auth.uid();
  public catalogue metadata is read-only to clients.
- A transaction test verified that one user cannot read another account or
  reassign ownership. Test rows were rolled back. Anonymous private requests
  return 401. Live sync saved the signed-in account's progress.
- The server uses @supabase/ssr with request-specific clients, HttpOnly cookies,
  PKCE code exchange and getUser verification. Supabase manages auth sessions;
  tokens are not returned to the frontend. Logout clears the account's local data.
- The exposed internal rls_auto_enable() trigger function had client EXECUTE
  privileges revoked. The remaining Supabase advisor warning concerns leaked
  password protection; EVUFLIX does not offer password-based sign-in.

## Still needs owner interaction

### Cloudflare Turnstile

Cloudflare Turnstile is now active on the website's sign-in endpoints. A real
Managed widget named EVUFLIX was created with the owner's approval, allowing
127.0.0.1 and localhost. Real keys are stored locally in .env and were never
printed in chat. A live browser challenge completed successfully; both sign-in
buttons became enabled. Google and email requests without a challenge were
rejected with HTTP 400. The temporary setup server has closed.

Use the eventual production hostname when deployed. The local keys use:

```text
TURNSTILE_SITE_KEY=...
TURNSTILE_SECRET_KEY=...
```

Still pending: In Supabase Authentication > Bot and Abuse Protection, enable
Turnstile using the same secret. Then set SUPABASE_CAPTCHA_ENABLED=true in .env.
Until that dashboard setting is enabled, the local backend validates both email
and Google tokens directly with Cloudflare. Afterwards, email tokens are checked
by Supabase and Google tokens by the backend. Tokens are never consumed twice.
Supabase-level protection matters because its public auth API exists separately
from the website's protected endpoints. Restart npm start after .env changes.

Cloudflare setup is saved. The Supabase dashboard still shows its sign-in page;
the owner must sign in there to allow the remaining dashboard configuration.

### Email codes and delivery

Email auth is enabled. Actual code delivery has NOT been verified with a mailbox.
In Supabase Authentication > Email Templates > Magic Link, include
`{{ .Token }}` to send a code; the default template sends a sign-in link.
The app supports code verification and PKCE link callbacks.

Configure a verified custom SMTP sender before opening sign-ups to arbitrary
visitors. Supabase's default email service has recipient/rate restrictions.
A working Google login does not prove email-code delivery.

### Redirect URLs

In Supabase Authentication > URL Configuration, Site URL should match the public
website. Allow these local callback URLs during development:

```text
http://127.0.0.1:3000/auth/google/callback
http://localhost:3000/auth/google/callback
```

The Google OAuth client's authorized redirect URI is the SUPABASE callback:
https://ibqktdcqnddxoitailqu.supabase.co/auth/v1/callback

The previous standalone Google/SMTP implementation remains available only when
Supabase is not configured. Its GOOGLE_CLIENT_SECRET/SMTP variables are not
required for the current Supabase mode.

## Operational limits

The website and torrent conversion still run on your computer. Supabase stores
account state and metadata; it does not host the video conversion server or all
movie files. Cached metadata, transient UI state and offline copies remain local.
New online search results are not automatically written into the public catalogue.
Account sync sends changed fields, debounces watch progress and retries after
network recovery. Concurrent edits on the same field use the latest saved value.

The old torrent-stream dependency tree still has six high-severity audit findings.
No breaking downgrade was forced. Public hosting and streaming dependency
migration remain separate from this completed database connection.

## Validation and references

npm test covers the player and both auth implementations. Supabase-specific tests
check server validation, verified-owner writes and cross-origin/anonymous rejection.
Real database assertions verified RLS and 649 saved titles.

- https://supabase.com/docs/guides/auth/server-side/creating-a-client
- https://supabase.com/docs/guides/auth/social-sign-in/auth-google
- https://supabase.com/docs/guides/auth/auth-email-passwordless
- https://supabase.com/docs/guides/auth/auth-captcha
- https://supabase.com/docs/guides/database/postgres/row-level-security
