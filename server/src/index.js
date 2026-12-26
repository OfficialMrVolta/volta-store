// Volta payments: hears from Stripe when someone pays, and tells the store app who owns what.
// The app never gets a key. Everything it can ask is in GET /owned, which only reads.
import { DurableObject } from 'cloudflare:workers';
import Stripe from 'stripe';

const API = '2026-12-16.endive';
const EVENTS = ['checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.async_payment_failed',
  'customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted', 'invoice.paid', 'invoice.payment_failed',
  'charge.refunded', 'charge.dispute.created', 'charge.dispute.closed', 'radar.early_fraud_warning.created'];
const PERSON = /^[A-F0-9]{8,20}$/, ITEM = /^[a-z]{1,20}$/;
const idOf = x => typeof x === 'string' ? x : x?.id || '';
const json = (o, status = 200) => Response.json(o, { status, headers: { 'cache-control': 'no-store' } });
const isLive = env => /^[sr]k_live_/.test(env.STRIPE_KEY || '');

export default {
  async fetch(req, env) {
    const till = env.TILL.get(env.TILL.idFromName('till')), u = new URL(req.url);
    if (req.method === 'POST' && u.pathname === '/stripe') {
      const [status, text] = await till.hear(await req.text(), req.headers.get('stripe-signature') || '');
      return new Response(text, { status });
    }
    if (req.method !== 'GET') return json({ error: 'NotFound' }, 404);
    if (u.pathname === '/owned') {
      const ids = [...new Set((u.searchParams.get('ids') || '').split(','))].filter(x => PERSON.test(x)).slice(0, 60);
      return env.STRIPE_KEY ? json({ live: isLive(env), owned: await till.owned(ids) }) : json({ error: 'NoKey' }, 503);
    }
    if (u.pathname === '/health') return json(await till.ready(u.origin));
    if (u.pathname === '/') {
      const r = await till.ready(u.origin);
      const say = r.ok ? r.live ? 'It works. Real payments are on.' : 'It works, in test mode. No real money can move.' : r.error === 'NoKey' ? 'Almost there. Add your Stripe key as a secret named STRIPE_KEY.' : 'Stripe didn’t accept the key. Check that it has the right permissions.';
      return new Response(`<!doctype html><meta name=viewport content="width=device-width"><title>Volta payments</title><body style="font:18px system-ui;background:#101014;color:#fff;padding:15vh 24px;max-width:520px;margin:auto"><h1>Volta payments</h1><p>${say}`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    return json({ error: 'NotFound' }, 404);
  }
};

/** One place that keeps every purchase. There's only ever one of these, so two messages can't mix each other up. */
export class Till extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS buys (id TEXT PRIMARY KEY, who TEXT, item TEXT, url TEXT, sub TEXT, pi TEXT, ok INTEGER, state TEXT, live INTEGER, at INTEGER, seen INTEGER);
      CREATE INDEX IF NOT EXISTS buys_who ON buys (who); CREATE INDEX IF NOT EXISTS buys_sub ON buys (sub); CREATE INDEX IF NOT EXISTS buys_pi ON buys (pi);
      CREATE TABLE IF NOT EXISTS notes (k TEXT PRIMARY KEY, v TEXT)`);
  }
  get stripe() { return this.client ||= new Stripe(this.env.STRIPE_KEY, { apiVersion: API, httpClient: Stripe.createFetchHttpClient(), maxNetworkRetries: 2, timeout: 15000 }); }
  note(k) { return this.sql.exec('SELECT v FROM notes WHERE k = ?', k).toArray()[0]?.v || ''; }
  mode() { return isLive(this.env) ? 'live' : 'test'; }

  /** The first visit after a key is added tells Stripe where to send its messages. */
  async ready(origin) {
    const live = isLive(this.env);
    if (!this.env.STRIPE_KEY) return { ok: false, live, error: 'NoKey' };
    if (this.note('hook:' + this.mode())) return { ok: true, live };
    this.making ||= (async () => {
      const h = await this.stripe.webhookEndpoints.create({ url: origin + '/stripe', enabled_events: EVENTS, api_version: API, description: 'Volta Games Store' });
      this.sql.exec('INSERT OR REPLACE INTO notes VALUES (?, ?)', 'hook:' + this.mode(), h.secret);
    })().finally(() => { this.making = null; });
    try { await this.making; return { ok: true, live }; } catch (e) { console.error('setup', e.type, e.code); return { ok: false, live, error: 'BadKey' }; }
  }

  /** A message from Stripe. It only says what to look at: the truth is fetched fresh, so late or repeated messages do no harm. */
  async hear(body, sig) {
    const secret = this.note('hook:' + this.mode());
    if (!secret) return [503, 'not set up'];
    let ev;
    try { ev = await this.stripe.webhooks.constructEventAsync(body, sig, secret, 300, Stripe.createSubtleCryptoProvider()); } catch (e) { return [400, 'bad signature']; }
    try {
      const o = ev.data.object, t = ev.type;
      if (t.startsWith('checkout.session.')) await this.look(o.id);
      else if (t.startsWith('customer.subscription.')) await this.bySub(o.id);
      else if (t.startsWith('invoice.')) await this.bySub(idOf(o.parent?.subscription_details?.subscription));
      else { // a refund, a dispute or a fraud warning
        const pi = idOf(o.payment_intent) || idOf((await this.stripe.charges.retrieve(idOf(o.charge) || o.id)).payment_intent);
        if (pi) await this.byPayment(pi);
      }
      return [200, 'ok'];
    } catch (e) { console.error(ev.type, e.type || e.name, e.code || e.message); return [500, 'try again']; } // Stripe sends it again later
  }
  async bySub(sub) {
    if (!sub) return;
    for (const s of (await this.stripe.checkout.sessions.list({ subscription: sub, limit: 1 })).data) await this.look(s.id);
  }
  async byPayment(pi) {
    const l = (await this.stripe.checkout.sessions.list({ payment_intent: pi, limit: 1 })).data;
    for (const s of l) await this.look(s.id);
    if (l.length) return;
    for await (const p of this.stripe.invoicePayments.list({ payment: { type: 'payment_intent', payment_intent: pi }, status: 'paid', limit: 100 })) {
      const inv = await this.stripe.invoices.retrieve(idOf(p.invoice));
      if (inv.parent?.type === 'subscription_details') await this.bySub(idOf(inv.parent.subscription_details.subscription));
    }
  }

  /** Whether the money for one payment was given back or is being argued about. */
  async lost(pi) {
    if (!pi) return '';
    const c = (await this.stripe.paymentIntents.retrieve(pi, { expand: ['latest_charge'] })).latest_charge;
    if (!c) return '';
    if (c.refunded) return 'refunded';
    if (c.disputed && !(await this.stripe.disputes.list({ charge: c.id, limit: 10 })).data.every(d => ['won', 'warning_closed', 'prevented'].includes(d.status))) return 'disputed';
    return '';
  }

  /** Works out one purchase from what Stripe says right now, and writes it down. */
  async look(id) {
    const seen = Date.now(), s = await this.stripe.checkout.sessions.retrieve(id);
    if (s.status !== 'complete') return;
    const sub = idOf(s.subscription), pi = idOf(s.payment_intent), who = PERSON.test(s.client_reference_id || '') ? s.client_reference_id : '';
    let state = s.payment_status === 'unpaid' ? 'waiting' : 'paid', ok = state === 'paid';
    if (sub) {
      const x = await this.stripe.subscriptions.retrieve(sub);
      state = x.status; ok = ['active', 'trialing', 'past_due'].includes(x.status); // past_due: Stripe is still trying the card
      const last = idOf(x.latest_invoice);
      if (ok && last) for (const p of (await this.stripe.invoicePayments.list({ invoice: last, status: 'paid', limit: 10 })).data) { const l = await this.lost(idOf(p.payment?.payment_intent)); if (l) { state = l; ok = false; } }
    } else if (ok) { const l = await this.lost(pi); if (l) { state = l; ok = false; } }
    const url = s.payment_link ? (await this.stripe.paymentLinks.retrieve(idOf(s.payment_link))).url : '';
    let item = ITEM.test(s.metadata?.volta_item || '') ? s.metadata.volta_item : this.sql.exec('SELECT item FROM buys WHERE id = ?', id).toArray()[0]?.item || '';
    if (!item && url) item = await this.itemFor(url).catch(() => '');
    this.sql.exec(`INSERT INTO buys VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT (id) DO UPDATE SET who = excluded.who, item = excluded.item, ok = excluded.ok, state = excluded.state, seen = excluded.seen WHERE excluded.seen >= buys.seen`,
      id, who, item, url, sub, pi, ok ? 1 : 0, state, s.livemode ? 1 : 0, s.created, seen);
  }
  /** Which item a payment link sells, from the store's own public list. */
  async itemFor(url) {
    const c = await (await fetch(this.env.CATALOG, { cf: { cacheTtl: 60 } })).json(), hit = x => x && (x.link === url || x.sale?.link === url);
    for (const [k, x] of Object.entries(c.shop?.items || {})) if (hit(x) && ITEM.test(k)) return k;
    for (const g of [...c.games || [], ...c.hidden || []]) if (g.developer === c.owner) for (const x of g.items || []) if (hit(x) && ITEM.test(x.id)) return x.id;
    return '';
  }

  async owned(ids) {
    const out = {}, live = isLive(this.env) ? 1 : 0;
    for (const who of ids) for (const b of this.sql.exec('SELECT * FROM buys WHERE who = ? AND ok = 1 AND live = ?', who, live).toArray()) {
      if (!b.item && b.url && !(this.tried?.[b.id] > Date.now() - 6e4)) { // sold before the item was in the list
        (this.tried ||= {})[b.id] = Date.now();
        b.item = await this.itemFor(b.url).catch(() => '');
        if (b.item) this.sql.exec('UPDATE buys SET item = ? WHERE id = ?', b.item, b.id);
      }
      if (b.item) (out[who] ||= {})[b.item] = b.at;
    }
    return out;
  }
}
