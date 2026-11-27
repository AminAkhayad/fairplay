# Fair Play

Futsal matchmaking: when your official opponent forfeits, find another team in your province for a friendly.

- `index.html` – the web app
- `config.js` – your Supabase project URL and publishable key
- `supabase/schema.sql` – the database (tables, security rules, functions)
- `vendor/supabase.js` – Supabase browser library (v2.117.3)

## How it works

All friendlies are played at one hall (`venueName` in `config.js`, now Circus Arena).

- **Accounts** use Supabase Auth (passwords hashed with bcrypt by Supabase).
- **Team**: name, level, number of players and an optional logo. No player list, no hall.
- **Planning** (styled like a hall booking page): 1. pick a date → 2. pick a duration (1h, 1h30, 2h)
  → 3. teams that look for an opponent at that time, each with a green **Bevestig** button
  → 4. pick a time and press **Tegenstander zoeken**.
- **First to confirm plays**: when a team searches, every other team gets a push notification;
  the first team that presses *Bevestig* gets the match (`accept_call`, row-locked, so never two).
  Your own search shows a red **Verwijder** button.
- **WhatsApp**: after searching or confirming, a *Deel via WhatsApp* button opens WhatsApp with a
  ready-made message for the team's group (free; no WhatsApp Business account needed).
- **Mijn wedstrijden**: upcoming friendlies (share / cancel), own searches, played matches.
- **Admin** (only accounts with `is_admin = 1` in the `profiles` table): bookings per month, busiest days,
  kick-off times, levels and more.
- Security is enforced in the database (Row Level Security + functions in `schema.sql`).

## Setup (one time, ~10 minutes)

1. Create a free account and a new project at <https://supabase.com> (region: West EU / Frankfurt or Paris).
2. In the project: **SQL Editor → New query**, paste the whole of `supabase/schema.sql`, click **Run**.
   Run it again after every update of this file — it upgrades the database and keeps all data.
3. Copy the **Project URL** (Project Settings → Data API) and the **Publishable key**
   (Project Settings → API Keys, starts with `sb_publishable_`) into `config.js`.
   Never use the **Secret key** (`sb_secret_...`) in the app.
4. **Authentication → URL Configuration**: set **Site URL** to where the app runs
   (e.g. `https://aminakhayad.github.io/fairplay/`), so the email confirmation link opens the app.
5. Optional while testing: **Authentication → Providers → Email** → turn off *Confirm email*
   so new accounts can log in immediately.

Note: free Supabase projects pause after a week without activity; you can resume them from the dashboard.

## Push notifications (optional)

Phones get a notification for challenges, matches, Fair Play matches, scores and chat messages,
also when the app is closed. Android: works in Chrome. iPhone: only after "Add to Home Screen" (iOS 16.4+).

1. Run the latest `supabase/schema.sql` (creates `push_subscriptions`).
2. Supabase → **Edge Functions** → Deploy a new function → **Via Editor** → name it `notify`,
   paste `supabase/functions/notify/index.ts`, deploy. In the function's settings, turn **off**
   "Enforce JWT verification" (the function checks its own secret instead).
3. Edge Functions → **Secrets**: add `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`
   (e.g. `mailto:you@example.com`) and `WEBHOOK_SECRET` (a long random string). The public key
   must match `vapidPublicKey` in `config.js`. Never commit the private key or the webhook secret.
4. Database → **Webhooks** → create webhooks of type *Supabase Edge Functions* → `notify`,
   method POST, with HTTP header `x-webhook-secret: <WEBHOOK_SECRET>`:
   - table `calls`, event Insert (tells all teams that someone searches an opponent)
   - table `matches`, events Insert + Update
   - table `messages`, event Insert (only needed if chat comes back)

