import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// QR sign-up (Ian, 2026-12-01): the /go poster page, cash voucher cards and event passes.
// Cards and passes are ordinary access codes in FileMaker whose clock starts on first use, so
// these tests pin: what gets written (type, seconds, the Notes tag the batch/event is found by),
// that a batch name is used once, that switching a batch off spares cards already scanned, and
// that an event link can't be forged, outlived or over-claimed.

const fm = { rows: [], nextId: 1, failAfter: null };
const unescape = (v) => String(v).replace(/^==/, '').replace(/\\(.)/g, '$1');
const exact = (val, q) => String(val ?? '') === unescape(q);
const word = (val, q) => String(val ?? '').toLowerCase().includes(unescape(q).toLowerCase());

vi.mock('../../fm-client.js', async (importOriginal) => {
  const mod = await importOriginal();
  const find = (queries) => fm.rows.filter((r) => queries.some((q) => Object.entries(q).every(([k, v]) =>
    String(v).startsWith('==') ? exact(r.fieldData[k], v) : word(r.fieldData[k], v))));
  return {
    ...mod,
    fmCreateRecord: vi.fn(async (_layout, fieldData) => {
      if (fm.failAfter != null && fm.rows.length >= fm.failAfter) throw new Error('FM is down');
      fm.rows.push({ recordId: String(fm.nextId++), fieldData: { ...fieldData } });
      return {};
    }),
    fmFindRecords: vi.fn(async (_layout, queries) => {
      const data = find(queries);
      return data.length ? { ok: true, data, total: data.length } : { ok: false, code: '401', data: [], total: 0 };
    }),
    fmFindAll: vi.fn(async (_layout, queries) => {
      const data = find(queries);
      return data.length ? { ok: true, data, total: data.length } : { ok: false, code: '401', data: [], total: 0 };
    }),
    fmUpdateRecord: vi.fn(async (_layout, recordId, fields) => {
      const r = fm.rows.find((x) => x.recordId === recordId);
      if (r) Object.assign(r.fieldData, fields);
    }),
  };
});

const paystackCalls = [];
vi.mock('../../lib/paystack.js', async (importOriginal) => {
  const mod = await importOriginal();
  return {
    ...mod,
    paystackRequest: vi.fn(async (method, path, body) => {
      paystackCalls.push({ method, path, body });
      return { data: { reference: 'ref_qr_1', authorization_url: 'https://checkout.paystack.test/x' } };
    }),
    getSubscriptionPlanAmount: vi.fn(async () => 2999),
  };
});

let app;
const ADMIN = { 'X-Admin-Key': 'test-admin-secret' };
// Every claim carries an email (Ian, 2026-12-01: "They should all require an email").
const claim = (q, email = 'fan@example.com') => request(app).post('/api/pass/claim').send({ ...q, email });
const startCard = (code, email) => request(app).post('/api/card/redeem').send({ code, email });

beforeAll(async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'mad-qr-cards-'));
  ({ app } = await import('../../server.js'));
});

beforeEach(() => { fm.rows = []; fm.nextId = 1; fm.failAfter = null; paystackCalls.length = 0; });

describe('/go — the poster QR page', () => {
  it('serves the page without a token', async () => {
    const res = await request(app).get('/go?src=soweto-taxi-rank');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Free 7-day trial');
    expect(res.text).toContain('/api/payments/trial');
    expect(res.text).toContain('Get the Android app');
  });

  it('credits the poster in the trial and checkout requests (mad_taster campaign qr-<src>)', async () => {
    const res = await request(app).get('/go');
    expect(res.text).toMatch(/campaign = src \? 'qr-' \+ src : 'qr'/);
    expect(res.text).toMatch(/sessionStorage\.setItem\('mad_taster'/);
    expect(res.text).toMatch(/via: \{ campaign: campaign \}/);
  });
});

describe('checkouts carry the poster that brought the buyer', () => {
  it('puts via into the Paystack metadata of a pass', async () => {
    const res = await request(app).post('/api/payments/initialize')
      .send({ email: 'buyer@example.com', plan: Object.keys((await import('../../lib/paystack.js')).PAYSTACK_PLANS)[0], via: { campaign: 'qr-Soweto Taxi!' } });
    expect(res.status).toBe(200);
    expect(paystackCalls[0].body.metadata.via).toBe('qr-sowetotaxi');
  });

  it('puts via into a subscription checkout too, and leaves it out when none was sent', async () => {
    await request(app).post('/api/payments/subscribe').send({ email: 'buyer@example.com', via: { campaign: 'qr-mall' } });
    await request(app).post('/api/payments/subscribe').send({ email: 'buyer@example.com' });
    expect(paystackCalls[0].body.metadata.via).toBe('qr-mall');
    expect(paystackCalls[1].body.metadata).not.toHaveProperty('via');
  });
});

describe('voucher cards (admin)', () => {
  it('refuses without the admin key', async () => {
    const res = await request(app).post('/api/cards/batches').send({ batch: 'B1', days: 30, count: 2 });
    expect(res.status).toBe(401);
    expect(fm.rows).toHaveLength(0);
  });

  it('makes a batch of first-use codes tagged with batch and serial', async () => {
    const res = await request(app).post('/api/cards/batches').set(ADMIN).send({ batch: 'b1', days: 30, count: 3, note: 'Thabo [spaza]' });
    expect(res.status).toBe(200);
    expect(res.body.batch).toBe('B1');
    expect(res.body.cards.map((c) => c.serial)).toEqual(['0001', '0002', '0003']);
    expect(res.body.cards[0].code).toMatch(/^MASS-/);
    const f = fm.rows[0].fieldData;
    expect(f.Token_Type).toBe('voucher');
    expect(f.Token_Duration_Hours).toBe(String(30 * 86400));   // seconds; the clock starts on first use
    expect(f.Active).toBe(1);
    expect(f.Notes).toBe('[card B1 #0001] 30-day voucher card — Thabo  spaza');
    expect(f.Expiration_Date).toBeUndefined();
  });

  it('offers only 7- and 30-day cards, and a batch name only once', async () => {
    expect((await request(app).post('/api/cards/batches').set(ADMIN).send({ batch: 'B2', days: 14, count: 1 })).status).toBe(400);
    expect((await request(app).post('/api/cards/batches').set(ADMIN).send({ batch: 'B2', days: 7, count: 1 })).status).toBe(200);
    const again = await request(app).post('/api/cards/batches').set(ADMIN).send({ batch: 'B2', days: 7, count: 1 });
    expect(again.status).toBe(400);
    expect(again.body.error).toMatch(/already exists/);
    expect((await request(app).post('/api/cards/batches').set(ADMIN).send({ batch: 'B3', days: 7, count: 201 })).status).toBe(400);
  });

  it('does not confuse batch B1 with B12', async () => {
    await request(app).post('/api/cards/batches').set(ADMIN).send({ batch: 'B12', days: 7, count: 2 });
    const one = await request(app).post('/api/cards/batches').set(ADMIN).send({ batch: 'B1', days: 30, count: 1 });
    expect(one.status).toBe(200);
    const list = await request(app).get('/api/cards/batches').set(ADMIN);
    expect(list.body.batches.map((b) => [b.batch, b.total, b.days])).toEqual([['B1', 1, [30]], ['B12', 2, [7]]]);
  });

  it('switching a batch off stops unused cards but spares the ones already scanned', async () => {
    await request(app).post('/api/cards/batches').set(ADMIN).send({ batch: 'S1', days: 30, count: 3 });
    fm.rows[0].fieldData.First_Used = '12/01/2026 10:00:00';   // card #0001 was sold and scanned
    const off = await request(app).post('/api/cards/batches/S1/off').set(ADMIN).send({});
    expect(off.body).toMatchObject({ ok: true, switched: 2, keptUsed: 1 });
    expect(fm.rows.map((r) => r.fieldData.Active)).toEqual([1, 0, 0]);
    const status = await request(app).get('/api/cards/batches/S1').set(ADMIN);
    expect(status.body).toMatchObject({ total: 3, used: 1, unused: 0, off: 2 });
  });

  it('a card needs an email before it signs in; then its 30 days start; a switched-off card is refused', async () => {
    const made = await request(app).post('/api/cards/batches').set(ADMIN).send({ batch: 'V1', days: 30, count: 2 });
    const [first, second] = made.body.cards;
    const before = await request(app).post('/api/access/validate').send({ token: first.code, sessionId: 'sess-card-0' });
    expect(before.body.valid).toBe(false);
    expect(fm.rows[0].fieldData.First_Used).toBeUndefined();     // refused before its clock could start
    expect((await startCard(first.code, 'not-an-email')).status).toBe(400);
    const started = await startCard(first.code.toLowerCase(), 'Buyer@Example.com');
    expect(started.status).toBe(200);
    expect(started.body).toMatchObject({ ok: true, token: first.code, days: 30 });
    expect(fm.rows[0].fieldData.Email).toBe('buyer@example.com');
    const ok = await request(app).post('/api/access/validate').send({ token: first.code, sessionId: 'sess-card-1' });
    expect(ok.body.valid).toBe(true);
    expect(ok.body.type).toBe('voucher');
    const days = (new Date(ok.body.expirationDate) - Date.now()) / 86400000;
    expect(Math.round(days)).toBe(30);
    expect(fm.rows[0].fieldData.First_Used).toBeTruthy();
    await request(app).post('/api/cards/batches/V1/off').set(ADMIN).send({});
    expect((await startCard(second.code, 'late@example.com')).status).toBe(410);
    const off = await request(app).post('/api/access/validate').send({ token: second.code, sessionId: 'sess-card-2' });
    expect(off.body.valid).toBe(false);
  });

  it('the same email can open a card again; another email cannot take it; non-card codes are refused', async () => {
    const made = await request(app).post('/api/cards/batches').set(ADMIN).send({ batch: 'W1', days: 7, count: 1 });
    const { code } = made.body.cards[0];
    expect((await startCard(code, 'first@example.com')).status).toBe(200);
    expect((await startCard(code, 'FIRST@example.com')).status).toBe(200);
    const other = await startCard(code, 'second@example.com');
    expect(other.status).toBe(409);
    expect(fm.rows[0].fieldData.Email).toBe('first@example.com');
    fm.rows.push({ recordId: '99', fieldData: { Token_Code: 'MASS-TRI-AL1', Token_Type: 'trial', Active: 1 } });
    expect((await startCard('MASS-TRI-AL1', 'x@example.com')).status).toBe(404);
    expect((await startCard('MASS-NOT-HER', 'x@example.com')).status).toBe(404);
  });

  it('serves the card page', async () => {
    const res = await request(app).get('/card?c=MASS-AAA-BBB');
    expect(res.status).toBe(200);
    expect(res.text).toContain('/api/card/redeem');
    expect(res.text).toContain('Your email');
  });

  it('returns the cards already made when FileMaker stops part-way', async () => {
    fm.failAfter = 5;
    const res = await request(app).post('/api/cards/batches').set(ADMIN).send({ batch: 'P1', days: 30, count: 12 });
    expect(res.status).toBe(502);
    expect(res.body.partial).toBe(true);
    expect(res.body.cards).toHaveLength(5);
  });
});

describe('event passes', () => {
  const nextWeek = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
  const link = async (over = {}) => {
    const res = await request(app).post('/api/cards/event-link').set(ADMIN).send({ e: 'braai-fest', h: 48, u: nextWeek, m: 2, ...over });
    expect(res.status).toBe(200);
    return Object.fromEntries(new URLSearchParams(res.body.path.split('?')[1]));
  };

  beforeEach(async () => { (await import('../../routes/cards.js'))._resetPassCountsForTests(); });

  it('serves the pass page', async () => {
    const res = await request(app).get('/pass?e=x');
    expect(res.status).toBe(200);
    expect(res.text).toContain('/api/pass/claim');
  });

  it('only an admin can sign a link', async () => {
    expect((await request(app).post('/api/cards/event-link').send({ e: 'x1', h: 48, u: nextWeek, m: 5 })).status).toBe(401);
  });

  it('a scan makes a first-use code for the event, up to the limit', async () => {
    const q = await link();
    const a = await claim(q);
    expect(a.status).toBe(200);
    expect(a.body.token).toMatch(/^MASS-/);
    expect(fm.rows[0].fieldData).toMatchObject({ Token_Type: 'event', Token_Duration_Hours: String(48 * 3600), Notes: '[event braai-fest] 48-hour event pass', Email: 'fan@example.com' });
    expect((await claim(q)).status).toBe(200);
    const full = await claim(q);
    expect(full.status).toBe(410);
    expect(fm.rows).toHaveLength(2);
  });

  it('a limit of 0 means no limit — only the last day ends it (Ian: "To unlimited users")', async () => {
    const q = await link({ e: 'black-coffee-grand-parade', h: 72, m: 0 });
    const all = await Promise.all(Array.from({ length: 12 }, () => claim(q)));
    expect(all.every((r) => r.status === 200)).toBe(true);
    expect(fm.rows).toHaveLength(12);
    expect(fm.rows[0].fieldData).toMatchObject({ Token_Duration_Hours: String(72 * 3600), Notes: '[event black-coffee-grand-parade] 72-hour event pass' });
    const ended = await link({ e: 'black-coffee-grand-parade', h: 72, m: 0, u: '2020-01-01' });
    expect((await claim(ended)).status).toBe(410);
    expect((await request(app).post('/api/cards/event-link').set(ADMIN).send({ e: 'x2', h: 48, u: nextWeek, m: -1 })).status).toBe(400);
  });

  it('a crowd scanning at once cannot overshoot the limit', async () => {
    const q = await link({ m: 3 });
    const all = await Promise.all(Array.from({ length: 8 }, () => claim(q)));
    expect(all.filter((r) => r.status === 200)).toHaveLength(3);
    expect(fm.rows).toHaveLength(3);
  });

  it('a pass needs an email (any well-formed address for now)', async () => {
    const q = await link();
    expect((await request(app).post('/api/pass/claim').send(q)).status).toBe(400);
    expect((await claim(q, 'nope')).status).toBe(400);
    expect(fm.rows).toHaveLength(0);
    expect((await claim(q, 'Anyone@Anywhere.test')).status).toBe(200);
    expect(fm.rows[0].fieldData.Email).toBe('anyone@anywhere.test');
  });

  it('refuses an edited link (longer pass, higher limit)', async () => {
    const q = await link();
    expect((await claim({ ...q, h: '168' })).status).toBe(400);
    expect((await claim({ ...q, m: '5000' })).status).toBe(400);
    expect(fm.rows).toHaveLength(0);
  });

  it('refuses after the last day, and when the event is switched off', async () => {
    const past = await link({ u: '2020-01-01' });
    expect((await claim(past)).status).toBe(410);
    const q = await link({ e: 'gig-off' });
    process.env.EVENT_PASSES_OFF = 'other, gig-off';
    try {
      expect((await claim(q)).status).toBe(410);
    } finally { delete process.env.EVENT_PASSES_OFF; }
    expect(fm.rows).toHaveLength(0);
  });

  it('reports how many passes an event has given', async () => {
    const q = await link();
    await claim(q);
    const res = await request(app).get('/api/cards/event/braai-fest').set(ADMIN);
    expect(res.body).toMatchObject({ ok: true, given: 1 });
  });
});
