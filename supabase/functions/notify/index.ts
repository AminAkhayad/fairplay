// Supabase Edge Function "notify": sends push notifications and WhatsApp messages.
// Called by Database Webhooks on the tables "calls" (insert), "matches" and "messages".
//
// Secrets (Edge Functions → Secrets): VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY,
// VAPID_SUBJECT (e.g. mailto:you@example.com) and WEBHOOK_SECRET.
// WhatsApp (optional, WhatsApp Business Platform / Meta Cloud API):
//   WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID, and optionally WHATSAPP_API_VERSION (default v23.0),
//   WHATSAPP_LANG (default nl), WHATSAPP_TEMPLATE_SEARCH / _MATCH / _CANCEL (template names),
//   VENUE_NAME (default Circus Arena). WhatsApp is skipped when the token is missing.
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.
import { createClient } from 'npm:@supabase/supabase-js@2.45.4';
import webpush from 'npm:web-push@3.6.7';

/* ---------- who gets which notification ---------- */
export type Row = Record<string, any>;
export type Payload = { type: 'INSERT' | 'UPDATE' | 'DELETE'; table: string; record: Row | null; old_record: Row | null };
// team = one team; allExcept = every team in that province except this team (broadcast)
export type Note = { team?: string; allExcept?: string; province?: string; title: string; body: string; tag: string };

const day = (d: string) => {
  const [y, m, dd] = d.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, dd)).toLocaleDateString('nl-BE', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
};
const at = (r: Row) => (r.kickoff ? ` om ${String(r.kickoff).slice(0, 5)}` : '');
const dur = (m: number) => (m === 90 ? '1u30' : m === 120 ? '2u' : '1u');

/** names: team id -> team name */
export function describe(p: Payload, names: Record<string, string>, provinces: Record<string, string> = {}): Note[] {
  const r = p.record;
  if (!r) return [];
  const n = (id: string) => names[id] || 'Een team';

  // a team searches an opponent -> tell every other team (first to confirm plays)
  if (p.table === 'calls' && p.type === 'INSERT' && r.status === 'open') {
    return [{ allExcept: r.team_id, province: provinces[r.team_id], tag: `call-${r.id}`,
      title: '⚽ Tegenstander gezocht',
      body: `${n(r.team_id)} zoekt een tegenstander op ${day(r.day)}${at(r)} (${dur(r.duration_minutes)}). Eerst bevestigd = jij speelt!` }];
  }
  if (p.table === 'messages' && p.type === 'INSERT') {
    const body = String(r.body || '');
    return [{ team: r.recipient, title: n(r.sender), body: body.length > 140 ? body.slice(0, 137) + '…' : body, tag: `chat-${r.sender}` }];
  }
  if (p.table !== 'matches') return [];

  const o = p.old_record || {};
  const tag = `match-${r.id}`;
  const c = r.challenger, op = r.opponent;
  const when = `${day(r.day)}${at(r)}`;

  if (p.type === 'INSERT') {
    // a team confirmed a search: tell the team that was searching
    if (r.status === 'accepted') return [{ team: c, tag, title: '✅ Bevestigd! Jullie spelen', body: `${n(op)} heeft bevestigd: wedstrijd op ${when}.` }];
    if (r.suggested) {
      return [c, op].map(team => ({ team, tag, title: '⚡ Fair Play match',
        body: `${n(team === c ? op : c)} is ook nog vrij op ${when}. Bevestig om te spelen!` }));
    }
    return [{ team: op, tag, title: 'Nieuwe uitdaging', body: `${n(c)} wil spelen op ${when}.` }];
  }

  if (p.type !== 'UPDATE' || o.status === undefined) return [];
  const from = o.status, to = r.status;

  if (from === 'pending' && to === 'accepted') {
    return [c, op].map(team => ({ team, tag, title: 'MATCH! ⚽', body: `Jullie spelen tegen ${n(team === c ? op : c)} op ${when}.` }));
  }
  if (from === 'pending' && to === 'pending' && r.suggested && r.confirmed_by && !o.confirmed_by) {
    const other = r.confirmed_by === c ? op : c;
    return [{ team: other, tag, title: '⚡ Fair Play match', body: `${n(r.confirmed_by)} heeft bevestigd voor ${when} — nu jij!` }];
  }
  if (from === 'pending' && to === 'declined' && !r.suggested) {
    return [{ team: c, tag, title: 'Geweigerd', body: `${n(op)} kan niet op ${day(r.day)}.` }];
  }
  if (from === 'accepted' && to === 'cancelled' && r.cancelled_by) {
    const other = r.cancelled_by === c ? op : c;
    return [{ team: other, tag, title: '❌ Wedstrijd geannuleerd', body: `${n(r.cancelled_by)} heeft de wedstrijd van ${when} geannuleerd.` }];
  }
  if (from === 'accepted' && to === 'result_pending' && r.result_by) {
    const other = r.result_by === c ? op : c;
    return [{ team: other, tag, title: 'Bevestig de score', body: `${n(r.result_by)} heeft de score van ${day(r.day)} ingevuld.` }];
  }
  if (to === 'no_show' && from !== 'no_show' && r.no_show) {
    return [{ team: r.no_show, tag, title: 'No-show gemeld', body: `${n(r.no_show === c ? op : c)} meldt dat jullie niet kwamen opdagen op ${day(r.day)}.` }];
  }
  return [];
}

/* ---------- which WhatsApp template to send ---------- */
// Templates must be approved by Meta first (see README). {{1}}, {{2}}… are filled in with params.
export type Wa = { team?: string; allExcept?: string; province?: string; template: 'search' | 'match' | 'cancel'; params: string[] };
export function whatsappFor(p: Payload, names: Record<string, string>, provinces: Record<string, string> = {}): Wa[] {
  const r = p.record;
  if (!r) return [];
  const n = (id: string) => names[id] || 'Een team';
  const when = (x: Row) => [day(x.day), String(x.kickoff || '').slice(0, 5)];
  if (p.table === 'calls' && p.type === 'INSERT' && r.status === 'open') {
    // {{1}} team zoekt een tegenstander op {{2}} om {{3}} ({{4}})
    return [{ allExcept: r.team_id, province: provinces[r.team_id], template: 'search', params: [n(r.team_id), ...when(r), dur(r.duration_minutes)] }];
  }
  if (p.table !== 'matches') return [];
  if (p.type === 'INSERT' && r.status === 'accepted') {
    // {{1}} heeft bevestigd: wedstrijd op {{2}} om {{3}}
    return [{ team: r.challenger, template: 'match', params: [n(r.opponent), ...when(r)] }];
  }
  const o = p.old_record || {};
  if (p.type === 'UPDATE' && o.status === 'accepted' && r.status === 'cancelled' && r.cancelled_by) {
    // {{1}} heeft de wedstrijd van {{2}} om {{3}} geannuleerd
    const other = r.cancelled_by === r.challenger ? r.opponent : r.challenger;
    return [{ team: other, template: 'cancel', params: [n(r.cancelled_by), ...when(r)] }];
  }
  return [];
}

/* ---------- sending ---------- */
const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const PUSH_ON = !!(Deno.env.get('VAPID_PUBLIC_KEY') && Deno.env.get('VAPID_PRIVATE_KEY'));
if (PUSH_ON) webpush.setVapidDetails(
  Deno.env.get('VAPID_SUBJECT') || 'mailto:admin@example.com',
  Deno.env.get('VAPID_PUBLIC_KEY')!,
  Deno.env.get('VAPID_PRIVATE_KEY')!,
);
const SECRET = Deno.env.get('WEBHOOK_SECRET');
const WA_TOKEN = Deno.env.get('WHATSAPP_TOKEN'), WA_PHONE_ID = Deno.env.get('WHATSAPP_PHONE_NUMBER_ID');
const WA_VERSION = Deno.env.get('WHATSAPP_API_VERSION') || 'v23.0', WA_LANG = Deno.env.get('WHATSAPP_LANG') || 'nl';
const WA_TEMPLATES: Record<string, string> = {
  search: Deno.env.get('WHATSAPP_TEMPLATE_SEARCH') || 'tegenstander_gezocht',
  match: Deno.env.get('WHATSAPP_TEMPLATE_MATCH') || 'wedstrijd_bevestigd',
  cancel: Deno.env.get('WHATSAPP_TEMPLATE_CANCEL') || 'wedstrijd_geannuleerd',
};

async function sendWhatsApp(phone: string, template: string, params: string[]) {
  const res = await fetch(`https://graph.facebook.com/${WA_VERSION}/${WA_PHONE_ID}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${WA_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp', to: phone.replace(/^\+/, ''), type: 'template',
      template: { name: template, language: { code: WA_LANG },
        components: [{ type: 'body', parameters: params.map(text => ({ type: 'text', text })) }] },
    }),
  });
  if (!res.ok) throw new Error(`WhatsApp ${res.status}: ${await res.text()}`);
}

Deno.serve(async (req) => {
  // only our own database webhook may call this function
  if (!SECRET || req.headers.get('x-webhook-secret') !== SECRET) return new Response('forbidden', { status: 403 });

  const payload = (await req.json()) as Payload;
  const r = payload.record || {};
  const ids = [r.challenger, r.opponent, r.sender, r.recipient, r.confirmed_by, r.cancelled_by, r.result_by, r.no_show, r.team_id].filter(Boolean);
  const { data: teams } = await sb.from('teams').select('id, name, owner, province').in('id', ids.length ? ids : ['00000000-0000-0000-0000-000000000000']);
  const names = Object.fromEntries((teams || []).map(t => [t.id, t.name]));
  const owners: Record<string, string> = Object.fromEntries((teams || []).map(t => [t.id, t.owner]));
  const provinces = Object.fromEntries((teams || []).map(t => [t.id, t.province]));

  let sent = 0, removed = 0;
  for (const note of PUSH_ON ? describe(payload, names, provinces) : []) {
    // who receives it: one team's owner, or every other team's owner in the province
    let users: string[] = [];
    if (note.team && owners[note.team]) users = [owners[note.team]];
    if (note.allExcept && note.province) {
      const { data: all } = await sb.from('teams').select('owner').eq('province', note.province).neq('id', note.allExcept);
      users = (all || []).map(t => t.owner);
    }
    if (!users.length) continue;
    const { data: subs } = await sb.from('push_subscriptions').select('endpoint, p256dh, auth').in('user_id', users);
    for (const s of subs || []) {
      try {
        await webpush.sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          JSON.stringify({ title: note.title, body: note.body, tag: note.tag }),
          { TTL: 60 * 60 * 24 },
        );
        sent++;
      } catch (e: any) {
        // the phone unsubscribed or the app was removed: forget this device
        if (e?.statusCode === 404 || e?.statusCode === 410) {
          await sb.from('push_subscriptions').delete().eq('endpoint', s.endpoint);
          removed++;
        } else console.error('push failed', e?.statusCode, e?.body || e?.message);
      }
    }
  }

  // WhatsApp to captains who gave their number and did not switch it off
  let whatsapp = 0;
  if (WA_TOKEN && WA_PHONE_ID) {
    for (const w of whatsappFor(payload, names, provinces)) {
      let teamIds: string[] = [];
      if (w.team) teamIds = [w.team];
      if (w.allExcept && w.province) {
        const { data: all } = await sb.from('teams').select('id').eq('province', w.province).neq('id', w.allExcept);
        teamIds = (all || []).map(t => t.id);
      }
      if (!teamIds.length) continue;
      const { data: contacts } = await sb.from('team_contacts').select('phone').in('team_id', teamIds).eq('whatsapp_opt_in', true);
      for (const c of contacts || []) {
        try { await sendWhatsApp(c.phone, WA_TEMPLATES[w.template], w.params); whatsapp++; }
        catch (e: any) { console.error('whatsapp failed', e?.message); }
      }
    }
  }
  return Response.json({ sent, removed, whatsapp });
});
