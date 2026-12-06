# Fair Play

Futsal matchmaking: when your official opponent forfeits, find another team in your province for a friendly.

- `index.html` – the web app
- `config.js` – your Supabase project URL and publishable key
- `supabase/schema.sql` – the database (tables, security rules, functions)
- `vendor/supabase.js` – Supabase browser library (v2.117.3)

## How it works

All friendlies are played at one hall (`venueName` / `venueLocation` in `config.js`, now Circus Arena).

- **Planning** (no login needed to look): 1. what to book (Voetbal, Verjaardag, Bubble voetbal)
  → 2. date → 3. duration → 4. time → 5. **your reservation**: number of players and the checkbox
  **"Ik zoek een tegenstander"** → *Reservering bevestigen* (login needed).
- With the box ticked a **popup** asks how to find an opponent:
  - **Automatisch** (`calls.auto = true`, default): Fair Play invites the registered teams, see below;
  - **Zelf delen** (`calls.auto = false`): nobody is invited automatically; the team shares its own
    WhatsApp link (`#i=<call id>`) and any team with the link can accept. *Toch automatisch laten zoeken*
    switches later (`go_auto`), which sends the first wave.
- **Behind the scenes** for *Automatisch*:
  1. invitation (WhatsApp + push) to teams of the same **rank ±1**;
  2. a **waiting screen** with a 15-minute countdown and a preview of the WhatsApp invitation;
  3. no answer after **15 minutes** → the invitation goes to **all teams** (pg_cron job `widen_searches`);
  4. the **first team that accepts** plays (`accept_call`, row-locked).
- **After acceptance**: both teams get a confirmation (WhatsApp + push + MATCH screen) with date, time,
  location and the **first name + WhatsApp button of the other captain** (only if they agreed to WhatsApp).
  If the team that accepted cancels, the reservation stays and the search **restarts automatically**.
- **Mijn reserveringen**: invitations (Accepteren / Weigeren), upcoming reservations and matches, played matches.
- **Accounts**: Supabase Auth (bcrypt). **Team**: name, rank 1–10, number of players, optional logo/WhatsApp.
- **Admin** (`is_admin = 1` in `profiles`): bookings per month, busiest days, kick-off times, …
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
4. Database → **Webhooks** (Integrations → Database Webhooks) → webhooks of type *Supabase Edge Functions* → `notify`,
   method POST, HTTP header `x-webhook-secret: <WEBHOOK_SECRET>`:
   - table `calls`, events **Insert + Update** (invitations, second wave after 15 minutes, restart after a cancellation)
   - table `matches`, events Insert + Update (confirmation and cancellation)
5. Database → **Extensions** → enable **pg_cron**, then run `schema.sql` again: it schedules `widen_searches`
   every minute (the 15-minute step to all teams).

## WhatsApp messages (optional, paid per message)

When a team searches an opponent, every other team that gave a WhatsApp number (and ticked consent)
gets a WhatsApp message; the searching team gets one when its search is confirmed, the other team
when a friendly is cancelled. This uses the official **WhatsApp Business Platform (Meta Cloud API)**;
a normal WhatsApp account cannot send automatic messages.

1. Create a Meta Business account and a WhatsApp Business app at <https://developers.facebook.com>
   (WhatsApp → Getting started). Add a phone number for Fair Play (not a number already used in WhatsApp).
2. Create 3 message templates (WhatsApp Manager → Message templates), language **Dutch (nl)**:
   - `uitnodiging_wedstrijd`: `⚽ Uitnodiging voor een vriendschappelijke wedstrijd. {{1}} zoekt een tegenstander. 📅 {{2}} 🕗 {{3}} 📍 {{4}}. Accepteer of weiger via {{5}} — wie eerst accepteert, speelt!`
   - `wedstrijd_bevestigd`: `✅ Wedstrijd bevestigd! Jullie spelen tegen {{1}}. 📅 {{2}} 🕗 {{3}} 📍 {{4}}. Details en contact van de kapitein: {{5}}`
   - `wedstrijd_geannuleerd`: `❌ {{1}} heeft de wedstrijd van {{2}} ({{3}}) geannuleerd.`
   Example values for review: `Gent FC`, `zaterdag 12 december`, `20:00 – 21:30`, `Circus Arena, Dok Noord, Gent`, `https://aminakhayad.github.io/fairplay/#i=…`.
3. Create a **permanent access token** (System user in Business Settings, permission `whatsapp_business_messaging`).
4. Supabase → Edge Functions → Secrets: `WHATSAPP_TOKEN` (the token) and `WHATSAPP_PHONE_NUMBER_ID`
   (shown next to the phone number in the Meta app). Optional: `WHATSAPP_API_VERSION` (default `v23.0`).
5. Make sure the webhooks on `calls` (Insert + Update) and `matches` (Insert + Update) exist (see push notifications).

