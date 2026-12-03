import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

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
      const recordId = String(fm.nextId++);
      fm.rows.push({ recordId, fieldData: { ...fieldData } });
      return { recordId };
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

const sendFreeCode = vi.fn(async () => {});
vi.mock('../../lib/email.js', async (importOriginal) => ({
  ...(await importOriginal()),
  emailTransporter: { mocked: true },
  sendTrialEmail: vi.fn(async () => {}),
  sendMixerTrialEmail: vi.fn(async () => {}),
  sendFreeCodeEmail: (...args) => sendFreeCode(...args),
}));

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
// One free code per email: each claim is a new person unless the test names one.
let person = 0;
const claim = (q, email = `fan${++person}@example.com`) => request(app).post('/api/pass/claim').send({ ...q, email });
const startCard = (code, email) => request(app).post('/api/card/redeem').send({ code, email });

beforeAll(async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'mad-qr-cards-'));
  ({ app } = await import('../../server.js'));
});

beforeEach(() => { fm.rows = []; fm.nextId = 1; fm.failAfter = null; paystackCalls.length = 0; sendFreeCode.mockClear(); });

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

// Ian (2026-12-02), for The Vault's free 30-day cards: "these types of freebie vouchers are recorded
// when playing so we do not pay royalties on give aways".
describe('free cards and the plays on them', () => {
  const play = (token, over = {}) => {
    const r = request(app).post('/api/access/stream-events').set('X-Session-ID', over.session || randomUUID());
    if (token) r.set('X-Access-Token', token);
    return r.send({ eventType: 'PLAY', trackRecordId: '4711', durationSec: 200, positionSec: 0, playbackMode: 'FULL', ...over.body });
  };
  const plays = () => fm.rows.filter((r) => r.fieldData.TrackRecordID).map((r) => r.fieldData);
  const batch = async (body) => (await request(app).post('/api/cards/batches').set(ADMIN).send({ days: 30, count: 1, ...body })).body.cards[0];

  it('a free batch is made as giveaway codes, listed as free, and starts like any card', async () => {
    const card = await batch({ batch: 'VAULT1', free: true, note: 'The Vault' });
    expect(fm.rows[0].fieldData).toMatchObject({ Token_Type: 'giveaway', Token_Duration_Hours: String(30 * 86400), Notes: '[card VAULT1 #0001] 30-day free card — The Vault' });
    const list = await request(app).get('/api/cards/batches').set(ADMIN);
    expect(list.body.batches).toMatchObject([{ batch: 'VAULT1', total: 1, free: true }]);
    const early = await request(app).post('/api/access/validate').send({ token: card.code, sessionId: 'sess-free-0' });
    expect(early.body.valid).toBe(false);                        // email first, as for every QR code
    expect((await startCard(card.code, 'vinyl@example.com')).body).toMatchObject({ ok: true, days: 30 });
    const ok = await request(app).post('/api/access/validate').send({ token: card.code, sessionId: 'sess-free-1' });
    expect(ok.body).toMatchObject({ valid: true, type: 'giveaway' });
    expect((await request(app).post('/api/cards/batches').set(ADMIN).send({ batch: 'VAULT1', days: 30, count: 1 })).status).toBe(400);
    expect((await request(app).post('/api/cards/batches').set(ADMIN).send({ batch: 'VAULT2', days: 30, count: 1, free: 'yes' })).status).toBe(400);
  });

  it('a full play on a free card or an event pass is saved as GIVEAWAY; on a sold card it stays FULL', async () => {
    const free = await batch({ batch: 'VAULT1', free: true });
    const sold = await batch({ batch: 'B1' });
    fm.rows.push({ recordId: '900', fieldData: { Token_Code: 'MASS-EVT-001', Token_Type: 'event', Active: 1, Email: 'a@b.co' } });
    for (const [code, mode] of [[free.code, 'GIVEAWAY'], ['MASS-EVT-001', 'GIVEAWAY'], [sold.code, 'FULL']]) {
      expect((await play(code)).status).toBe(200);
      expect(plays().at(-1)).toMatchObject({ Token_Number: code, PlaybackMode: mode });
    }
  });

  it('a player cannot call its own play a giveaway, and a preview stays a preview', async () => {
    const free = await batch({ batch: 'VAULT1', free: true });
    const sold = await batch({ batch: 'B1' });
    await play(sold.code, { body: { playbackMode: 'GIVEAWAY' } });
    await play(free.code, { body: { playbackMode: 'PREVIEW' } });
    expect(plays().map((p) => p.PlaybackMode)).toEqual(['FULL', 'PREVIEW']);
  });

  it('a later event without the code does not wipe the mark', async () => {
    const free = await batch({ batch: 'VAULT1', free: true });
    const session = randomUUID();
    await play(free.code, { session });
    await play(null, { session, body: { eventType: 'PROGRESS', positionSec: 30 } });
    expect(plays()).toHaveLength(1);
    expect(plays()[0]).toMatchObject({ EventType: 'PROGRESS', Token_Number: free.code, PlaybackMode: 'GIVEAWAY' });
  });

  it('a busy FileMaker is not remembered as "no code": the next event marks the play', async () => {
    const free = await batch({ batch: 'VAULT1', free: true });
    const session = randomUUID();
    const { fmFindRecords } = await import('../../fm-client.js');
    fmFindRecords.mockResolvedValueOnce({ ok: false, code: '812', data: [] });
    await play(free.code, { session });
    expect(plays()[0].PlaybackMode).toBe('FULL');
    await play(free.code, { session, body: { eventType: 'PROGRESS', positionSec: 30 } });
    expect(plays()[0]).toMatchObject({ Token_Number: free.code, PlaybackMode: 'GIVEAWAY' });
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
    expect(fm.rows[0].fieldData).toMatchObject({ Token_Type: 'event', Token_Duration_Hours: String(48 * 3600), Notes: '[event braai-fest] 48-hour event pass', Email: expect.stringMatching(/^fan\d+@example\.com$/) });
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

  it('a shop QR can give 30 days: each email gets its own code (Ian, for The Vault), and no pass is longer', async () => {
    const q = await link({ e: 'the-vault', h: 720, m: 0 });
    const a = await claim(q, 'one@example.com');
    const b = await claim(q, 'two@example.com');
    expect(a.body.token).not.toBe(b.body.token);
    expect(fm.rows.map((r) => r.fieldData)).toMatchObject([
      { Token_Type: 'event', Token_Duration_Hours: String(30 * 86400), Email: 'one@example.com' },
      { Token_Type: 'event', Token_Duration_Hours: String(30 * 86400), Email: 'two@example.com' },
    ]);
    const ok = await request(app).post('/api/access/validate').send({ token: a.body.token, sessionId: 'sess-vault-1' });
    expect(Math.round((new Date(ok.body.expirationDate) - Date.now()) / 86400000)).toBe(30);
    const play = await request(app).post('/api/access/stream-events').set('X-Session-ID', randomUUID()).set('X-Access-Token', a.body.token)
      .send({ eventType: 'PLAY', trackRecordId: '4711', durationSec: 200, playbackMode: 'FULL' });
    expect(play.status).toBe(200);
    expect(fm.rows.at(-1).fieldData).toMatchObject({ Token_Number: a.body.token, PlaybackMode: 'GIVEAWAY' });
    expect((await request(app).post('/api/cards/event-link').set(ADMIN).send({ e: 'x3', h: 721, u: nextWeek, m: 0 })).status).toBe(400);
  });

  // Ian (2026-12-02): "can we also ensure an email can only get 1 free token of any kind".
  it('an email gets one pass, whatever its length or event, and the first code is never shown again', async () => {
    const vault = await link({ e: 'the-vault', h: 720, m: 0 });
    const first = await claim(vault, 'Fan@Example.com');
    expect(first.status).toBe(200);
    const again = await claim(vault, 'fan@example.com');
    expect(again.status).toBe(409);
    expect(JSON.stringify(again.body)).not.toContain(first.body.token);   // an unverified email must not open someone's code
    expect((await claim(await link({ e: 'gig', h: 48, m: 0 }), 'fan@example.com')).status).toBe(409);
    fm.rows[0].fieldData.Active = 0;                                       // ended or switched off still counts
    expect((await claim(vault, 'fan@example.com')).status).toBe(409);
    const rush = await Promise.all(Array.from({ length: 5 }, () => claim(vault, 'rush@example.com')));
    expect(rush.filter((r) => r.status === 200)).toHaveLength(1);
    expect(fm.rows).toHaveLength(2);
    const other = await link({ e: 'the-vault-cape', h: 720, m: 1 });
    expect((await claim(other, 'rush@example.com')).status).toBe(409);     // refused: uses up no place
    expect((await claim(other, 'third@example.com')).status).toBe(200);
    expect((await claim(other, 'fourth@example.com')).status).toBe(410);
  });

  it('a trial, a free split, a free card or a deleted account blocks a pass; a sold card or a paid plan does not', async () => {
    const q = await link({ m: 0 });
    const { emailFingerprint } = await import('../../lib/account-delete.js');
    const row = (f) => fm.rows.push({ recordId: `x${fm.rows.length}`, fieldData: f });
    for (const type of ['trial', 'mixer-trial', 'giveaway']) {
      row({ Token_Code: `T-${type}`, Token_Type: type, Active: 1, Email: `${type}@gmail.com` });
      expect((await claim(q, `${type}@gmail.com`)).status, type).toBe(409);
    }
    expect((await claim(q, 'tri.al+2@gmail.com')).status).toBe(409);       // the same mailbox, spelled differently
    row({ Token_Type: 'trial', Active: 0, Email: '', Notes: `account-deleted 2026-12-01 h:${emailFingerprint('gone@example.com')}` });
    expect((await claim(q, 'gone@example.com')).status).toBe(409);
    row({ Token_Type: 'trial', Active: 0, Email: 'retry@example.com' });   // email failed, or switched off by hand
    expect((await claim(q, 'retry@example.com')).status).toBe(200);
    for (const type of ['voucher', 'valid']) {
      row({ Token_Type: type, Active: 1, Email: `${type}@example.com` });
      expect((await claim(q, `${type}@example.com`)).status, type).toBe(200);
    }
  });

  it('a pass blocks a trial, a free split and a free card; a sold card still starts', async () => {
    expect((await claim(await link({ m: 0 }), 'fan@example.com')).status).toBe(200);
    const trial = await request(app).post('/api/payments/trial').send({ email: 'fan@example.com' });
    expect(trial.status).toBe(409);
    const { default: mixerRouter } = await import('../../routes/mixer.js');
    const { default: express } = await import('express');
    const mixer = express().use(express.json()).use('/api/mixer', mixerRouter);
    expect((await request(mixer).post('/api/mixer/trial').send({ email: 'fan@example.com' })).status).toBe(409);
    const make = async (body) => (await request(app).post('/api/cards/batches').set(ADMIN).send({ days: 30, count: 1, ...body })).body.cards[0];
    const free = await make({ batch: 'F1', free: true });
    expect((await startCard(free.code, 'fan@example.com')).status).toBe(409);
    expect(fm.rows.find((r) => r.fieldData.Token_Code === free.code).fieldData.Email).toBeUndefined();
    expect((await startCard(free.code, 'new@example.com')).status).toBe(200);
    expect((await startCard(free.code, 'new@example.com')).status).toBe(200);   // its own card opens again
    expect((await startCard((await make({ batch: 'S1' })).code, 'fan@example.com')).status).toBe(200);
  });

  // Ian (2026-12-02): "I used a token and never got an email" → "Yes, email the code".
  it('emails the code of a new pass or free card, once; not for a sold card, a refusal or a re-opened card', async () => {
    const q = await link({ m: 0 });
    const a = await claim(q, 'one@example.com');
    expect(a.body.emailed).toBe(true);
    expect((await claim(q, 'one@example.com')).status).toBe(409);
    const make = async (body) => (await request(app).post('/api/cards/batches').set(ADMIN).send({ days: 30, count: 1, ...body })).body.cards[0];
    const free = await make({ batch: 'M1', free: true });
    expect((await startCard(free.code, 'two@example.com')).body.emailed).toBe(true);
    expect((await startCard(free.code, 'two@example.com')).body.emailed).toBe(false);
    expect((await startCard((await make({ batch: 'M2' })).code, 'three@example.com')).body.emailed).toBe(false);
    await vi.waitFor(() => expect(sendFreeCode).toHaveBeenCalledTimes(2));
    expect(sendFreeCode.mock.calls).toEqual([
      ['one@example.com', { tokenCode: a.body.token, hours: 48 }],
      ['two@example.com', { tokenCode: free.code, hours: 720 }],
    ]);
  });

  it('an email that fails does not stop the pass, nor the next email', async () => {
    sendFreeCode.mockRejectedValueOnce(new Error('smtp down'));
    const q = await link({ m: 0 });
    expect((await claim(q, 'one@example.com')).status).toBe(200);
    expect((await claim(q, 'two@example.com')).status).toBe(200);
    await vi.waitFor(() => expect(sendFreeCode).toHaveBeenCalledTimes(2));
  });

  it('the email carries the code, a sign-in link and the right length', async () => {
    const { freeCodeContent } = await import('../../lib/email.js');
    for (const [hours, span] of [[720, '30 days'], [24, '1 day'], [1, '1 hour'], [36, '36 hours']]) {
      const { subject, html } = freeCodeContent({ tokenCode: 'MASS-AAA-BBB', hours });
      expect(subject).toBe(`Your MAD access code: ${span} free`);
      expect(html).toContain('MASS-AAA-BBB');
      expect(html).toContain('/access?token=MASS-AAA-BBB');
      expect(html).toContain(`free ${span} of MAD`);
    }
  });

  it('a FileMaker that cannot answer gives no second pass', async () => {
    const vault = await link({ e: 'the-vault', h: 720, m: 0 });
    const { fmFindRecords } = await import('../../fm-client.js');
    fmFindRecords.mockResolvedValueOnce({ ok: false, code: '812', data: [] });
    expect((await claim(vault, 'fan@example.com')).status).toBe(502);
    expect(fm.rows).toHaveLength(0);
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

  // Ian (2026-12-02): the QR goes to the printers before the album exists — only /e/<event> is printed.
  describe('the printed address /e/<event>', () => {
    const scan = (name) => request(app).get(`/e/${name}`);
    const set = (v) => { process.env.EVENT_LINKS = v; };
    afterEach(() => { delete process.env.EVENT_LINKS; });
    const params = (res) => Object.fromEntries(new URLSearchParams(res.headers.location.split('?')[1]));

    it('sends a scan to a working pass with the rules of the moment, then the album once it is set', async () => {
      set(`other: hours=24, until=${nextWeek}; black-coffee: hours=72, until=${nextWeek}, limit=0`);
      const before = await scan('Black-Coffee');
      expect(before.status).toBe(302);
      expect(before.headers.location).toMatch(/^\/pass\?/);
      expect(before.headers['cache-control']).toBe('no-store');
      expect(params(before)).toMatchObject({ e: 'black-coffee', h: '72', u: nextWeek, m: '0' });
      expect(params(before).c).toBeUndefined();
      expect((await claim(params(before))).status).toBe(200);
      set(`black-coffee: hours=48, until=${nextWeek}, limit=0, album=CDGMP 123`);   // changed after printing
      const after = params(await scan('black-coffee'));
      expect(after).toMatchObject({ h: '48', c: 'CDGMP 123' });
      expect((await claim(after)).body.hours).toBe(48);
    });

    it('is never an error: not set up, badly set up or a strange name gets the poster page', async () => {
      expect((await scan('black-coffee')).headers.location).toBe('/go?src=event-black-coffee');
      set('black-coffee: hours=lots, until=soon');
      expect((await scan('black-coffee')).headers.location).toBe('/go?src=event-black-coffee');
      expect((await scan('%3Cscript%3E')).headers.location).toBe('/go?src=event-script');
    });

    it('the album in the link is cleaned, so it can only ever be a catalogue number', async () => {
      set(`x1: hours=24, until=${nextWeek}, album=A"<b>&//evil`);
      expect(params(await scan('x1')).c).toBe('Ab&//evil');
      const page = (await request(app).get('/pass')).text;
      expect(page).toContain("'/?cat=' + encodeURIComponent(cat)");
    });

    // Ian (2026-12-03), Gallo G100 Festival: "we can land on the G100 page which I will customise".
    it('can land on the G100 page instead; only named pages, and an album wins', async () => {
      set(`gallo-g100-festival: hours=72, until=${nextWeek}, page=G100`);
      const res = await scan('Gallo-G100-Festival');
      expect(params(res)).toMatchObject({ e: 'gallo-g100-festival', h: '72', pg: 'g100' });
      expect((await claim(params(res))).status).toBe(200);
      set(`gallo-g100-festival: hours=72, until=${nextWeek}, page=https://evil.example`);
      expect(params(await scan('gallo-g100-festival')).pg).toBeUndefined();
      set(`gallo-g100-festival: hours=72, until=${nextWeek}, page=g100, album=CDGMP 123`);
      expect(params(await scan('gallo-g100-festival'))).toMatchObject({ c: 'CDGMP 123' });
      expect(params(await scan('gallo-g100-festival')).pg).toBeUndefined();
      const page = (await request(app).get('/pass')).text;
      expect(page).toContain("q.get('pg') === 'g100'");
      expect(page).toContain("'/?tab=' + page");
    });
  });

  it('reports how many passes an event has given', async () => {
    const q = await link();
    await claim(q);
    const res = await request(app).get('/api/cards/event/braai-fest').set(ADMIN);
    expect(res.body).toMatchObject({ ok: true, given: 1 });
  });
});
