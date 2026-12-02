/**
 * routes/cards.js — voucher cards (cash) and event passes.
 *
 *   /api/cards/*      admin only (X-Admin-Key): make, list and switch off card batches; sign an
 *                     event's QR link. Driven by the page at /admin/cards.
 *   /api/pass/claim   public: an event QR's page asks for a pass here (with an email).
 *   /api/card/redeem  public: a voucher card's page (/card) starts the card with an email.
 *
 * See lib/voucher-cards.js (the codes) and lib/event-passes.js (the signed event link).
 */
import { Router } from 'express';
import { requireAdminKey } from './admin.js';
import { makeBatch, batchCards, summarise, listBatches, switchOffBatch, eventPassCount, mintEventPass, redeemCard } from '../lib/voucher-cards.js';
import { isStrictEmail } from '../lib/validators.js';
import { signPass, checkPassLink, cleanEventId } from '../lib/event-passes.js';
import { emailTransporter, sendFreeCodeEmail } from '../lib/email.js';
import { oneFreeCode, inTurn } from '../lib/free-codes.js';
import { APP_BASE_URL } from '../lib/trial-links.js';

export const cardsAdminRouter = Router();
cardsAdminRouter.use(requireAdminKey);
cardsAdminRouter.use((_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });

const fail = (res, err, what) => {
  console.error(`[cards] ${what} failed:`, err?.message || err);
  res.status(502).json({ ok: false, error: `${what} failed — FileMaker did not answer. Try again in a minute.` });
};

cardsAdminRouter.get('/batches', async (_req, res) => {
  try { res.json({ ok: true, batches: await listBatches() }); } catch (err) { fail(res, err, 'Listing batches'); }
});

// One batch with its codes — for printing (again).
cardsAdminRouter.get('/batches/:id', async (req, res) => {
  try {
    const cards = await batchCards(req.params.id);
    if (!cards.length) return res.status(404).json({ ok: false, error: 'No such batch.' });
    res.json({ ok: true, batch: cards[0].batch, ...summarise(cards), cards });
  } catch (err) {
    if (/Batch names/.test(err?.message)) return res.status(400).json({ ok: false, error: err.message });
    fail(res, err, 'Reading the batch');
  }
});

cardsAdminRouter.post('/batches', async (req, res) => {
  try {
    const out = await makeBatch(req.body || {});
    res.status(out.ok ? 200 : out.partial ? 502 : 400).json(out);
  } catch (err) { fail(res, err, 'Making the batch'); }
});

cardsAdminRouter.post('/batches/:id/off', async (req, res) => {
  try {
    const out = await switchOffBatch(req.params.id, { includeUsed: req.body?.includeUsed === true });
    res.status(out.ok ? 200 : 404).json(out);
  } catch (err) { fail(res, err, 'Switching the batch off'); }
});

// The signed link for an event's QR code, plus how many passes it has given so far.
cardsAdminRouter.post('/event-link', async (req, res) => {
  const out = signPass(req.body || {});
  if (!out.ok) return res.status(400).json(out);
  let given = null;
  try { given = await eventPassCount(out.pass.e); } catch { /* the link is still good */ }
  res.json({ ok: true, ...out.pass, path: `/pass?${out.query}`, url: `${APP_BASE_URL()}/pass?${out.query}`, given });
});

cardsAdminRouter.get('/event/:id', async (req, res) => {
  const id = cleanEventId(req.params.id);
  if (!id) return res.status(400).json({ ok: false, error: 'Not an event name.' });
  try { res.json({ ok: true, event: id, given: await eventPassCount(id) }); } catch (err) { fail(res, err, 'Counting passes'); }
});

// ── Public: claim an event pass ───────────────────────────────────────────────
export const passRouter = Router();

// One process (cluster.js MAX_WORKERS defaults to 1): claims for one event take turns, and the
// count is read from FileMaker once (then every 10 minutes) and kept here, so a crowd scanning
// together can't overshoot the limit and each scan isn't a full FileMaker search.
const counts = new Map();   // event → { n, at }
const COUNT_TTL_MS = 10 * 60 * 1000;

// Send someone their own copy of a free code (Ian, 2026-12-02). Never waited for: they are already
// signed in, so a slow or failed email must not stop them. One at a time, so a crowd scanning
// together doesn't open hundreds of mail connections. Returns whether an email is on its way.
function emailFreeCode(email, tokenCode, hours) {
  if (!emailTransporter) return false;
  inTurn('free-code-email', () => sendFreeCodeEmail(email, { tokenCode, hours }))
    .catch((err) => console.error(`[cards] Free code email to ${email} failed:`, err?.message || err));
  return true;
}

passRouter.post('/claim', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const check = checkPassLink(req.body || {});
  if (!check.ok) return res.status(check.status).json({ ok: false, error: check.error });
  const { e, h, m } = check.pass;
  // Every pass carries an email (Ian, 2026-12-01). Any well-formed address for now — no check that
  // it is real. One free code per email, of any kind and length (Ian, 2026-12-02; lib/free-codes.js).
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!isStrictEmail(email)) return res.status(400).json({ ok: false, error: 'Please type your email address.' });
  try {
    // No limit (m = 0): nothing to count, so claims don't queue for the event.
    const give = () => m === 0 ? mintEventPass(e, h, email).then((token) => ({ token })) : inTurn(e, async () => {
      let c = counts.get(e);
      if (!c || Date.now() - c.at > COUNT_TTL_MS) {
        c = { n: await eventPassCount(e), at: Date.now() };
        counts.set(e, c);
      }
      if (c.n >= m) return { full: true };
      const token = await mintEventPass(e, h, email);
      c.n += 1;
      return { token };
    });
    const out = await oneFreeCode(email, give);
    if (!out) return res.status(409).json({ ok: false, error: 'This email has already had its free access. Each email gets it once.' });
    if (out.full) return res.status(410).json({ ok: false, error: 'All the free passes for this event have been claimed.' });
    console.log(`[cards] Event pass for ${e}: ${out.token} (${h} h)`);
    res.json({ ok: true, token: out.token, hours: h, emailed: emailFreeCode(email, out.token, h) });
  } catch (err) {
    console.error(`[cards] Event pass for ${e} failed:`, err?.message || err);
    res.status(502).json({ ok: false, error: 'We could not make your pass just now. Please try again in a minute.' });
  }
});

// ── Public: start a voucher card with an email ────────────────────────────────
export const cardRouter = Router();

cardRouter.post('/redeem', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!isStrictEmail(email)) return res.status(400).json({ ok: false, error: 'Please type your email address.' });
  const code = String(req.body?.code || '').trim().toUpperCase();
  try {
    // One card at a time, so two people typing the same code together can't both claim it.
    const out = await inTurn(`card:${code}`, () => redeemCard(code, email));
    if (!out.ok) return res.status(out.status).json({ ok: false, error: out.error });
    console.log(`[cards] Card ${out.code} started (${out.days} days)`);
    const emailed = out.justStartedFree && out.days > 0 && emailFreeCode(email, out.code, out.days * 24);
    res.json({ ok: true, token: out.code, days: out.days, emailed });
  } catch (err) {
    console.error('[cards] Card start failed:', err?.message || err);
    res.status(502).json({ ok: false, error: 'We could not start your card just now. Please try again in a minute.' });
  }
});

export function _resetPassCountsForTests() { counts.clear(); }
