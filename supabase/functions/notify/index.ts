// Supabase Edge Function "notify": sends push notifications and WhatsApp messages.
// Called by Database Webhooks on "calls" (Insert + Update) and "matches" (Insert + Update).
//
// Flow ("Ik zoek een tegenstander" when reserving):
//   1. calls INSERT            -> invitation to teams of rank ±1 (wave 1); only for "Automatisch", not for "Zelf delen"
//   2. calls UPDATE wave 1 -> 2 -> after 15 minutes: invitation to all other teams (wave 2, via pg_cron)
//   3. calls UPDATE reopened    -> the opponent cancelled: invite again (wave 1)
//   4. matches INSERT accepted  -> both teams: match confirmed
//   5. matches UPDATE cancelled -> the other team: friendly cancelled
//
// Secrets (Edge Functions → Secrets): WEBHOOK_SECRET (always);
//   push: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT;
//   WhatsApp (WhatsApp Business Platform / Meta Cloud API): WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID,
//   optional WHATSAPP_API_VERSION (v23.0), WHATSAPP_LANG (nl), WHATSAPP_TEMPLATE_INVITE / _MATCH / _CANCEL;
//   optional APP_URL (link in messages), VENUE_LOCATION (e.g. "Circus Arena, Dok Noord, Gent").
// Push or WhatsApp is skipped when its secrets are missing.
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.
import { createClient } from 'npm:@supabase/supabase-js@2.45.4';
import webpush from 'npm:web-push@3.6.7';

export type Row = Record<string, any>;
export type Payload = { type: 'INSERT' | 'UPDATE' | 'DELETE'; table: string; record: Row | null; old_record: Row | null };
/** who: one team, or the teams invited to a search (wave 1, or wave 2 minus those already invited) */
export type Who = { team: string } | { invite: string; wave: 1 | 2 };
export type Msg = Who & { kind: 'invite' | 'match' | 'cancel'; title: string; body: string; tag: string; params: string[] };

const env = (k: string) => Deno.env.get(k);
const APP_URL = () => env('APP_URL') || 'https://aminakhayad.github.io/fairplay/';
const LOCATION = () => env('VENUE_LOCATION') || 'Circus Arena, Dok Noord, Gent';

const dayName = (d: string) => {
  const [y, m, dd] = d.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, dd)).toLocaleDateString('nl-BE', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
};
/** "20:00 – 21:30" */
export const timeRange = (kickoff: string, minutes = 60) => {
  const [h, m] = String(kickoff || '00:00').split(':').map(Number);
  const end = h * 60 + m + (minutes || 60);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(h)}:${pad(m)} – ${pad(Math.floor(end / 60) % 24)}:${pad(end % 60)}`;
};

/** What to send for one database change. names: team id -> name; durations: call id -> minutes. */
export function messagesFor(p: Payload, names: Record<string, string>, durations: Record<string, number> = {}): Msg[] {
  const r = p.record, o = p.old_record || {};
  if (!r) return [];
  const n = (id: string) => names[id] || 'Een team';

  if (p.table === 'calls') {
    if (r.status !== 'open' || r.auto === false) return [];                                // "Zelf delen": the team shares its own link
    let wave: 1 | 2 | null = null;
    if (p.type === 'INSERT') wave = 1;                                                      // new search
    else if (p.type === 'UPDATE' && o.auto === false && r.auto !== false) wave = 1;         // switched to "Automatisch"
    else if (p.type === 'UPDATE' && o.status && o.status !== 'open') wave = 1;              // reopened after a cancellation
    else if (p.type === 'UPDATE' && Number(o.wave) === 1 && Number(r.wave) === 2) wave = 2; // 15 minutes passed
    if (!wave) return [];
    const when = timeRange(r.kickoff, r.duration_minutes), date = dayName(r.day);
    return [{ invite: r.id, wave, kind: 'invite', tag: `call-${r.id}`,
      title: '⚽ Uitnodiging voor een wedstrijd',
      body: `${n(r.team_id)} zoekt een tegenstander: ${date}, ${when}, ${LOCATION()}. Wie eerst accepteert, speelt!`,
      params: [n(r.team_id), date, when, LOCATION(), `${APP_URL()}#i=${r.id}`] }];
  }

  if (p.table !== 'matches') return [];
  const c = r.challenger, op = r.opponent, tag = `match-${r.id}`;
  const when = timeRange(r.kickoff, durations[r.call_id] || 60), date = dayName(r.day);
  if (p.type === 'INSERT' && r.status === 'accepted') {
    // both teams: the match is on
    return [c, op].map(team => ({ team, kind: 'match' as const, tag, title: '✅ Wedstrijd bevestigd!',
      body: `Jullie spelen tegen ${n(team === c ? op : c)}: ${date}, ${when}, ${LOCATION()}.`,
      params: [n(team === c ? op : c), date, when, LOCATION(), `${APP_URL()}#r`] }));
  }
  if (p.type === 'UPDATE' && o.status === 'accepted' && r.status === 'cancelled' && r.cancelled_by) {
    const other = r.cancelled_by === c ? op : c;
    // the team that accepted cancelled: the reservation stays and the search restarts
    const again = r.cancelled_by === op && r.call_id ? ' We zoeken automatisch een nieuwe tegenstander.' : '';
    return [{ team: other, kind: 'cancel', tag, title: '❌ Wedstrijd geannuleerd',
      body: `${n(r.cancelled_by)} heeft de wedstrijd van ${date} (${when}) geannuleerd.${again}`,
      params: [n(r.cancelled_by), date, when] }];
  }
  return [];
}

/* ---------- sending ---------- */
const sb = createClient(env('SUPABASE_URL')!, env('SUPABASE_SERVICE_ROLE_KEY')!);
const PUSH_ON = !!(env('VAPID_PUBLIC_KEY') && env('VAPID_PRIVATE_KEY'));
if (PUSH_ON) webpush.setVapidDetails(env('VAPID_SUBJECT') || 'mailto:admin@example.com', env('VAPID_PUBLIC_KEY')!, env('VAPID_PRIVATE_KEY')!);
const WA_TEMPLATE: Record<string, string> = {
  invite: env('WHATSAPP_TEMPLATE_INVITE') || 'uitnodiging_wedstrijd',
  match: env('WHATSAPP_TEMPLATE_MATCH') || 'wedstrijd_bevestigd',
  cancel: env('WHATSAPP_TEMPLATE_CANCEL') || 'wedstrijd_geannuleerd',
};

async function sendWhatsApp(phone: string, template: string, params: string[]) {
  const res = await fetch(`https://graph.facebook.com/${env('WHATSAPP_API_VERSION') || 'v23.0'}/${env('WHATSAPP_PHONE_NUMBER_ID')}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env('WHATSAPP_TOKEN')}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp', to: phone.replace(/^\+/, ''), type: 'template',
      template: { name: template, language: { code: env('WHATSAPP_LANG') || 'nl' },
        components: [{ type: 'body', parameters: params.map(text => ({ type: 'text', text })) }] },
    }),
  });
  if (!res.ok) throw new Error(`WhatsApp ${res.status}: ${await res.text()}`);
}

/** team ids a message goes to */
async function recipients(w: Who): Promise<string[]> {
  if ('team' in w) return [w.team];
  const ids = async (wave: number): Promise<string[]> =>
    ((await sb.rpc('call_invitees', { p_call: w.invite, p_wave: wave })).data || []).map((x: any) => typeof x === 'string' ? x : x.call_invitees);
  if (w.wave === 1) return ids(1);
  const [first, all] = await Promise.all([ids(1), ids(2)]);
  return all.filter(t => !first.includes(t));   // only teams that were not invited yet
}

Deno.serve(async (req) => {
  const SECRET = env('WEBHOOK_SECRET');
  if (!SECRET || req.headers.get('x-webhook-secret') !== SECRET) return new Response('forbidden', { status: 403 });

  const payload = (await req.json()) as Payload;
  const r = payload.record || {};
  const ids = [r.challenger, r.opponent, r.cancelled_by, r.team_id].filter(Boolean);
  const { data: teams } = await sb.from('teams').select('id, name, owner').in('id', ids.length ? ids : ['00000000-0000-0000-0000-000000000000']);
  const names = Object.fromEntries((teams || []).map(t => [t.id, t.name]));
  const durations: Record<string, number> = {};
  if (r.call_id) {
    const { data: call } = await sb.from('calls').select('id, duration_minutes').eq('id', r.call_id).maybeSingle();
    if (call) durations[call.id] = call.duration_minutes;
  }

  let push = 0, removed = 0, whatsapp = 0;
  const waOn = !!(env('WHATSAPP_TOKEN') && env('WHATSAPP_PHONE_NUMBER_ID'));
  for (const msg of messagesFor(payload, names, durations)) {
    const teamIds = await recipients(msg);
    if (!teamIds.length) continue;

    if (PUSH_ON) {
      const { data: owners } = await sb.from('teams').select('owner').in('id', teamIds);
      const { data: subs } = await sb.from('push_subscriptions').select('endpoint, p256dh, auth').in('user_id', (owners || []).map(o => o.owner));
      for (const s of subs || []) {
        try {
          await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
            JSON.stringify({ title: msg.title, body: msg.body, tag: msg.tag }), { TTL: 60 * 60 * 24 });
          push++;
        } catch (e: any) {
          if (e?.statusCode === 404 || e?.statusCode === 410) { await sb.from('push_subscriptions').delete().eq('endpoint', s.endpoint); removed++; }
          else console.error('push failed', e?.statusCode, e?.body || e?.message);
        }
      }
    }
    if (waOn) {
      const { data: contacts } = await sb.from('team_contacts').select('phone').in('team_id', teamIds).eq('whatsapp_opt_in', true);
      for (const c of contacts || []) {
        try { await sendWhatsApp(c.phone, WA_TEMPLATE[msg.kind], msg.params); whatsapp++; }
        catch (e: any) { console.error('whatsapp failed', e?.message); }
      }
    }
  }
  return Response.json({ push, removed, whatsapp });
});
