import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A free pass has ended (Ian, 2026-12-02): one email offering to renew, with the event's own discount
// on the 30-day pass when EVENT_LINKS gives it one. The link's discount, buyer and end date can't be
// changed by whoever opens it, and it works once.

const fm = { rows: [], lockedId: null };
vi.mock('../../fm-client.js', async (importOriginal) => {
  const mod = await importOriginal();
  const want = (v) => String(v).replace(/^==/, '').replace(/\\(.)/g, '$1');
  const find = async (_l, queries) => {
    const data = fm.rows.filter((r) => queries.some((q) => Object.entries(q).every(([k, v]) =>
      k === 'Expiration_Date' || String(r.fieldData[k] ?? '').toLowerCase() === want(v).toLowerCase())));
    return data.length ? { ok: true, data, total: data.length } : { ok: false, code: '401', data: [], total: 0 };
  };
  return {
    ...mod,
    fmFindRecords: vi.fn(find),
    fmFindAll: vi.fn(find),
    fmUpdateRecord: vi.fn(async (_l, id, fields) => {
      if (id === fm.lockedId) throw new Error('FM 301 record in use');
      Object.assign(fm.rows.find((r) => r.recordId === id).fieldData, fields);
    }),
  };
});
const sent = [];
vi.mock('../../lib/email.js', async (importOriginal) => ({
  ...(await importOriginal()),
  sendPassRenewalEmail: vi.fn(async (email, opts) => { sent.push({ email, ...opts }); }),
}));
const paystackCalls = [];
vi.mock('../../lib/paystack.js', async (importOriginal) => ({
  ...(await importOriginal()),
  paystackRequest: vi.fn(async (_m, _e, body) => {
    paystackCalls.push(body);
    return { status: true, data: { authorization_url: 'https://checkout.paystack.com/x', reference: 'PS-1' } };
  }),
}));
const stripeCreated = [];
const fakeStripe = { checkout: { sessions: { create: async (p) => { stripeCreated.push(p); return { id: 'cs_test_1abc', url: 'https://checkout.stripe.com/c/pay/1' }; } } } };

let app, runPassRenewals, isDue, offers, email, fmStamp, stripeLib;
const DAY = 86400_000;
const quiet = { log() {}, warn() {}, error() {} };
beforeAll(async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'mad-renewals-'));
  process.env.FM_TIMEZONE_OFFSET = '0';
  process.env.AUTH_SECRET = process.env.AUTH_SECRET || 'test-auth-secret-at-least-32-characters-long';
  process.env.STRIPE_SECRET_KEY = 'sk_test_dummy';
  ({ app } = await import('../../server.js'));
  ({ runPassRenewals, isDue } = await import('../../lib/pass-renewals.js'));
  offers = await import('../../lib/renewal-offers.js');
  email = await import('../../lib/email.js');
  ({ fmStamp } = await import('../../lib/subscriptions.js'));
  stripeLib = await import('../../lib/stripe.js');
  process.env.FM_TIMEZONE_OFFSET = '0';
});
beforeEach(() => {
  fm.rows = []; fm.lockedId = null; sent.length = 0; paystackCalls.length = 0; stripeCreated.length = 0;
  process.env.EVENT_LINKS = 'black-coffee: hours=72, until=2026-12-16, offer=50; vault: offer=25, offerdays=3';
  stripeLib._setStripeClientForTests(fakeStripe);
});
afterEach(() => { delete process.env.EVENT_LINKS; delete process.env.PAYMENT_GATEWAY; });

const pass = (id, endedAgo, over = {}) => {
  const rec = { recordId: id, fieldData: {
    Token_Code: `MASS-${id}AA-BBB`, Token_Type: 'event', Active: 1, Email: `Fan${id}@example.com`,
    Expiration_Date: fmStamp(new Date(Date.now() - endedAgo)), Notes: '[event black-coffee] 72-hour event pass', ...over } };
  fm.rows.push(rec);
  return rec;
};
const paid = (mail) => fm.rows.push({ recordId: 'paid', fieldData: { Token_Type: 'valid', Active: 1, Email: mail, Expiration_Date: '' } });
const linkFor = (rec, percent = 50, ends = Date.now() + 7 * DAY) =>
  Object.fromEntries(new URL(offers.offerUrl(rec.fieldData.Token_Code, percent, ends)).searchParams);

describe('the email when a free pass ends', () => {
  it('goes out once, with the event’s discount and a working link', async () => {
    const rec = pass('1', 2 * 3600_000);
    expect(await runPassRenewals({ log: quiet })).toMatchObject({ due: 1, sent: 1, failed: 0 });
    expect(sent[0]).toMatchObject({ email: 'fan1@example.com', price: 'R29.99', offer: { percent: 50, price: 'R15.00' } });
    expect(rec.fieldData.Notes).toMatch(/^\[event black-coffee\] 72-hour event pass \[pass-renewal \d{4}-\d\d-\d\d\]$/);
    const q = Object.fromEntries(new URL(sent[0].offer.url).searchParams);
    expect((await request(app).get('/api/payments/offer').query(q)).status).toBe(200);
    expect(await runPassRenewals({ log: quiet })).toMatchObject({ due: 0, sent: 0 });
    expect(sent).toHaveLength(1);
  });

  it('a card batch has its own discount; an event without one gets the plain email', async () => {
    pass('1', 3600_000, { Token_Type: 'giveaway', Notes: '[card VAULT #0007] free card' });
    pass('2', 7200_000, { Notes: '[event jazz-fest] 72-hour event pass' });
    await runPassRenewals({ log: quiet });
    const by = Object.fromEntries(sent.map((s) => [s.email, s.offer]));
    expect(by['fan1@example.com']).toMatchObject({ percent: 25, price: 'R22.49' });
    expect(by['fan2@example.com']).toBeNull();
  });

  it('not for a pass still running, one ended long ago, a cash card, a cancelled code or a code without an email', () => {
    const due = (ago, over) => isDue(pass('9', ago, over).fieldData);
    expect(due(3600_000)).toBe(true);
    expect(due(-3600_000)).toBe(false);
    expect(due(6 * DAY)).toBe(false);
    expect(due(3600_000, { Token_Type: 'voucher' })).toBe(false);
    expect(due(3600_000, { Active: 0 })).toBe(false);
    expect(due(3600_000, { Email: '' })).toBe(false);
    expect(due(3600_000, { Expiration_Date: '' })).toBe(false);
  });

  it('not to someone who already pays; and a dry run changes nothing', async () => {
    const rec = pass('1', 3600_000);
    expect(await runPassRenewals({ dryRun: true, log: quiet })).toMatchObject({ due: 1, sent: 0 });
    expect(rec.fieldData.Notes).not.toMatch(/pass-renewal/);
    paid('fan1@example.com');
    expect(await runPassRenewals({ log: quiet })).toMatchObject({ sent: 0, skipped: 1 });
    expect(sent).toHaveLength(0);
  });

  it('a locked record waits for the next hour without holding up the others', async () => {
    pass('1', 7200_000); pass('2', 3600_000);
    fm.lockedId = '1';
    expect(await runPassRenewals({ log: quiet })).toMatchObject({ sent: 1, failed: 1 });
    expect(sent.map((s) => s.email)).toEqual(['fan2@example.com']);
    fm.lockedId = null;
    expect(await runPassRenewals({ log: quiet })).toMatchObject({ sent: 1 });
  });

  it('says the price, the last day and why they got it', () => {
    const c = email.passRenewalContent({ price: 'R29.99', offer: { percent: 50, price: 'R15.00', usd: '$1.50', url: 'https://x.test/offer?c=A&p=50', endsText: 'Friday 18 December' } });
    expect(c.subject).toContain('50% off');
    expect(c.html).toContain('R15.00');
    expect(c.html).toContain('Friday 18 December');
    expect(c.html).toContain('https://x.test/offer?c=A&amp;p=50');
    expect(c.html).toContain('We send it once');
    expect(email.passRenewalContent({ price: 'R29.99' }).html).not.toContain('% off');
  });
});

describe('the discount setting', () => {
  const note = '[event black-coffee] 72-hour event pass';
  it('is read when the email is sent, so it can change after printing; anything odd means no discount', () => {
    expect(offers.offerFor(note)).toEqual({ percent: 50, days: 7 });
    for (const [set, want] of [['offer=30, offerdays=10', { percent: 30, days: 10 }], ['offer=30, offerdays=90', { percent: 30, days: 7 }],
      ['offer=0', null], ['offer=100', null], ['offer=half', null], ['hours=72', null]]) {
      process.env.EVENT_LINKS = `black-coffee: ${set}`;
      expect(offers.offerFor(note)).toEqual(want);
    }
    expect(offers.offerFor('trial')).toBeNull();
  });
});

describe('paying with the link', () => {
  it('charges the discounted price to the pass’s own email, whatever the browser sends', async () => {
    const q = linkFor(pass('1', 3600_000));
    const res = await request(app).post('/api/payments/initialize').send({ offer: q, email: 'other@example.com', plan: '7-day' });
    expect(res.body.authorization_url).toBe('https://checkout.paystack.com/x');
    expect(paystackCalls[0]).toMatchObject({ email: 'fan1@example.com', amount: 1500 });
    expect(paystackCalls[0].metadata).toMatchObject({ plan_id: '30-day, 50% off', days: 30 });
  });

  it('and on Stripe the discounted dollar price', async () => {
    process.env.PAYMENT_GATEWAY = 'stripe';
    const res = await request(app).post('/api/payments/initialize').send({ offer: linkFor(pass('1', 3600_000)) });
    expect(res.body.authorization_url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    expect(stripeCreated[0].line_items[0].price_data).toMatchObject({ currency: 'usd', unit_amount: 150 });
    expect(stripeCreated[0].customer_email).toBe('fan1@example.com');
  });

  it('a changed discount, date or code is refused; so is an ended offer', async () => {
    const rec = pass('1', 3600_000);
    const q = linkFor(rec);
    const other = pass('2', 3600_000);
    for (const bad of [{ p: '80' }, { x: String(Number(q.x) + 99999) }, { c: other.fieldData.Token_Code }, { s: '' }, { p: ['50', '80'] }]) {
      expect((await request(app).post('/api/payments/initialize').send({ offer: { ...q, ...bad } })).status).toBe(400);
    }
    const old = linkFor(rec, 50, Date.now() - 1000);
    expect((await request(app).get('/api/payments/offer').query(old)).status).toBe(410);
    expect((await request(app).post('/api/payments/initialize').send({ offer: old })).status).toBe(410);
    expect(paystackCalls).toHaveLength(0);
  });

  it('works once: after buying, the link is refused', async () => {
    const q = linkFor(pass('1', 3600_000));
    paid('fan1@example.com');
    expect((await request(app).post('/api/payments/initialize').send({ offer: q })).status).toBe(409);
  });

  it('a withdrawn code, or one that was paid for, carries no offer', async () => {
    expect((await request(app).get('/api/payments/offer').query(linkFor(pass('1', 3600_000, { Active: 0 })))).status).toBe(410);
    expect((await request(app).get('/api/payments/offer').query(linkFor(pass('2', 3600_000, { Token_Type: 'voucher' })))).status).toBe(410);
  });

  it('the page shows Rand and dollar prices as that visitor may pay them', async () => {
    const q = linkFor(pass('1', 3600_000));
    const rand = await request(app).get('/api/payments/offer').query(q);
    expect(rand.body).toMatchObject({ ok: true, percent: 50, days: 30, rand: { was: 'R29.99', now: 'R15.00' }, usd: null });
    expect(JSON.stringify(rand.body)).not.toContain('fan1');
    process.env.PAYMENT_GATEWAY = 'stripe';
    const usd = await request(app).get('/api/payments/offer').query(q);
    expect(usd.body.rand).toBeNull();
    expect(usd.body.usd.now).toContain('1.50');
    expect((await request(app).get('/offer')).status).toBe(200);
  });

  it('an ordinary checkout still costs the full price', async () => {
    await request(app).post('/api/payments/initialize').send({ email: 'fan@example.com', plan: '30-day' });
    expect(paystackCalls[0]).toMatchObject({ amount: 2999 });
    expect(paystackCalls[0].metadata.plan_id).toBe('30-day');
  });
});
