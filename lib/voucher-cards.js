/**
 * lib/voucher-cards.js — cash voucher cards and event passes, both as ordinary access codes.
 *
 * Ian (2026-12-01): people who pay cash need a way in, and so do people at an event. Neither
 * needs new storage: an access code in FileMaker (API_Access_Tokens) only starts its clock on
 * FIRST USE — lib/auth.js stamps First_Used and Expiration_Date = first use + Token_Duration_Hours
 * (which holds seconds despite its name). So a code made today and printed on a card that sits
 * in a shop for three months still gives its full 30 days from the day it is scanned.
 *
 *   Voucher card  Token_Type 'voucher', Notes "[card B1 #0007] 30-day voucher card — <note>".
 *                 Made in batches (7 or 30 days, Ian: "Both 30 and 7 days"), one QR per card.
 *                 A batch can be switched off: its UNUSED cards go Active=0 (a card someone
 *                 already paid for and scanned keeps working unless includeUsed is asked for).
 *   Free card     The same card, given away instead of sold (Ian, 2026-12-02: a customer who buys
 *                 a vinyl at The Vault gets one): Token_Type 'giveaway', so its plays are saved as
 *                 PlaybackMode GIVEAWAY and no royalties are paid on them (lib/giveaways.js).
 *   Event pass    Token_Type 'event', Notes "[event braai-dec] 48-hour event pass". One QR at
 *                 the event; each scan makes a fresh code (lib/event-passes.js decides whether
 *                 a scan may) and the count of codes per event is read back from FileMaker.
 *
 * These codes are written to FileMaker ONLY — never to the JSON fallback store. That store sets
 * expirationDate at creation (wrong for a card that waits on a shelf) and doesn't survive deploys.
 */
import { fmCreateRecord, fmFindAll, fmFindRecords, fmUpdateRecord } from '../fm-client.js';
import { generateTokenCode } from './token-store.js';
import { fmExactMatch, escapeFmValue } from './validators.js';

const LAYOUT = () => process.env.FM_TOKENS_LAYOUT || 'API_Access_Tokens';

export const CARD_DAYS = [7, 30];         // Ian: "Both 30 and 7 days"
export const MAX_CARDS_PER_BATCH = 200;   // one request; FileMaker writes run a few at a time

const BATCH_RE = /^[A-Z0-9]{1,10}$/;
const CARD_TYPES = ['voucher', 'giveaway'];   // sold for cash / given away free
const CARD_TAG_RE = /\[card ([A-Z0-9]{1,10}) #(\d{1,5})\]/;
const EVENT_TAG_RE = /\[event ([a-z0-9-]{2,30})\]/;

export const cleanBatchId = (raw) => {
  const b = String(raw || '').trim().toUpperCase();
  return BATCH_RE.test(b) ? b : null;
};

/** One prepaid access code in FileMaker. Its clock starts on first use. Throws if FM refuses. */
export async function mintPrepaidCode({ type, seconds, notes, email = null }) {
  const code = generateTokenCode();
  await fmCreateRecord(LAYOUT(), {
    Token_Code: code,
    Token_Type: type,
    Active: 1,
    Token_Duration_Hours: String(Math.round(seconds)), // FM field stores seconds despite the name
    Notes: notes,
    ...(email ? { Email: email } : {}),
  });
  return code;
}

/** Every record of these types whose Notes carry `word` (FM word search), checked exactly by `match`. */
async function findTagged(types, word, match) {
  const r = await fmFindAll(LAYOUT(), types.map((type) => ({ Token_Type: fmExactMatch(type), Notes: escapeFmValue(word) })));
  if (!r.ok) {
    if (String(r.code) === '401') return [];   // FM 401 = no records match
    throw new Error(`FileMaker find failed: ${r.msg || r.status}`);
  }
  return r.data.filter((rec) => match(String(rec.fieldData?.Notes || '')));
}

const cardRow = (rec) => {
  const f = rec.fieldData || {};
  const m = CARD_TAG_RE.exec(String(f.Notes || '')) || [];
  const seconds = Number.parseInt(f.Token_Duration_Hours, 10);
  return {
    recordId: rec.recordId,
    batch: m[1] || null,
    serial: m[2] || null,
    code: f.Token_Code,
    days: Number.isFinite(seconds) ? Math.round(seconds / 86400) : null,
    used: !!String(f.First_Used || '').trim(),
    active: String(f.Active) === '1',
    free: f.Token_Type === 'giveaway',
  };
};

/** The cards of one batch, sorted by serial. */
export async function batchCards(batch) {
  const id = cleanBatchId(batch);
  if (!id) throw new Error('Batch names are 1–10 letters or digits.');
  const recs = await findTagged(CARD_TYPES, id, (notes) => (CARD_TAG_RE.exec(notes) || [])[1] === id);
  return recs.map(cardRow).sort((a, b) => Number(a.serial) - Number(b.serial));
}

/** Counts for one batch (no codes). */
export function summarise(cards) {
  return {
    total: cards.length,
    used: cards.filter((c) => c.used).length,
    unused: cards.filter((c) => !c.used && c.active).length,
    off: cards.filter((c) => !c.active).length,
    days: [...new Set(cards.map((c) => c.days))].filter(Boolean),
    free: cards.some((c) => c.free),
  };
}

/** Every batch there is, with its counts. */
export async function listBatches() {
  const recs = await findTagged(CARD_TYPES, 'card', (notes) => CARD_TAG_RE.test(notes));
  const by = new Map();
  for (const c of recs.map(cardRow)) {
    if (!by.has(c.batch)) by.set(c.batch, []);
    by.get(c.batch).push(c);
  }
  return [...by.entries()].map(([batch, cards]) => ({ batch, ...summarise(cards) }))
    .sort((a, b) => a.batch.localeCompare(b.batch, 'en', { numeric: true }));
}

/**
 * Make a batch of cards. A batch name is used once — a second "B1" would muddle serials and the
 * switch-off. Writes run four at a time; if FileMaker fails part-way, the cards already made are
 * returned with the error so nothing is lost (they can be printed, or switched off).
 * `free: true` = given away, not sold: plays on these cards earn no royalties.
 */
export async function makeBatch({ batch, days, count, note = '', free = false }) {
  const id = cleanBatchId(batch);
  if (!id) return { ok: false, error: 'Batch names are 1–10 letters or digits, e.g. B1 or SOWETO2.' };
  if (typeof free !== 'boolean') return { ok: false, error: 'Say whether the cards are free: true or false.' };
  const d = Number(days);
  if (!CARD_DAYS.includes(d)) return { ok: false, error: `Cards give ${CARD_DAYS.join(' or ')} days.` };
  const n = Number(count);
  if (!Number.isInteger(n) || n < 1 || n > MAX_CARDS_PER_BATCH) {
    return { ok: false, error: `Make 1 to ${MAX_CARDS_PER_BATCH} cards at a time.` };
  }
  const cleanNote = String(note || '').replace(/[\r\n[\]]/g, ' ').trim().slice(0, 80);
  if ((await batchCards(id)).length) return { ok: false, error: `Batch ${id} already exists. Use a new name.` };

  const cards = [];
  let failure = null;
  const serials = Array.from({ length: n }, (_, i) => String(i + 1).padStart(4, '0'));
  for (let i = 0; i < serials.length && !failure; i += 4) {
    const slice = serials.slice(i, i + 4);
    const made = await Promise.allSettled(slice.map((serial) => mintPrepaidCode({
      type: free ? 'giveaway' : 'voucher',
      seconds: d * 86400,
      notes: `[card ${id} #${serial}] ${d}-day ${free ? 'free' : 'voucher'} card${cleanNote ? ` — ${cleanNote}` : ''}`,
    }).then((code) => ({ serial, code, days: d, free }))));
    for (const m of made) {
      if (m.status === 'fulfilled') cards.push(m.value);
      else failure ||= m.reason?.message || String(m.reason);
    }
  }
  cards.sort((a, b) => Number(a.serial) - Number(b.serial));
  console.log(`[cards] Batch ${id}: ${cards.length}/${n} ${d}-day ${free ? 'free ' : ''}cards made${failure ? ` — STOPPED: ${failure}` : ''}`);
  if (failure) return { ok: false, partial: true, batch: id, cards, error: `FileMaker stopped after ${cards.length} of ${n} cards: ${failure}` };
  return { ok: true, batch: id, cards };
}

/**
 * Switch a batch off: its unused cards stop working (Active=0). Cards already scanned keep
 * working unless includeUsed — those belong to people who paid. Returns how many were switched.
 */
export async function switchOffBatch(batch, { includeUsed = false } = {}) {
  const cards = await batchCards(batch);
  if (!cards.length) return { ok: false, error: 'No such batch.' };
  const targets = cards.filter((c) => c.active && (includeUsed || !c.used));
  let switched = 0;
  for (const c of targets) {
    await fmUpdateRecord(LAYOUT(), c.recordId, { Active: 0 });
    switched++;
  }
  console.log(`[cards] Batch ${cleanBatchId(batch)} switched off: ${switched} card(s)${includeUsed ? ' (used ones too)' : ''}`);
  return { ok: true, switched, keptUsed: includeUsed ? 0 : cards.filter((c) => c.active && c.used).length };
}

/**
 * Start a card with an email (Ian, 2026-12-01: every QR code needs an email; any address for now,
 * tightened before the live site). The first email given is written onto the card; the same email
 * can open it again (a new phone), another email cannot. Until a card has an email, signing in with
 * its code is refused (lib/auth.js). Returns { ok, code, days } or { ok:false, status, error }.
 */
export async function redeemCard(rawCode, email) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!/^[A-Z0-9-]{6,40}$/.test(code)) return { ok: false, status: 400, error: 'Please type the code printed on your card.' };
  const r = await fmFindRecords(LAYOUT(), [{ Token_Code: fmExactMatch(code) }], { limit: 1 });
  if (!r.ok && String(r.code) !== '401') throw new Error(`FileMaker find failed: ${r.msg || r.status}`);
  const rec = r.ok ? r.data[0] : null;
  const f = rec?.fieldData || {};
  if (!rec || !CARD_TYPES.includes(f.Token_Type)) return { ok: false, status: 404, error: 'We don’t know that card code. Please check it and try again.' };
  if (String(f.Active) !== '1') return { ok: false, status: 410, error: 'This card has been switched off. Please ask where you got it.' };
  const mine = String(email).trim().toLowerCase();
  const onCard = String(f.Email || '').trim().toLowerCase();
  if (onCard && onCard !== mine) return { ok: false, status: 409, error: 'This card is already in use with another email address.' };
  if (!onCard) await fmUpdateRecord(LAYOUT(), rec.recordId, { Email: mine });
  const seconds = Number.parseInt(f.Token_Duration_Hours, 10);
  return { ok: true, code, days: Number.isFinite(seconds) ? Math.round(seconds / 86400) : null };
}

// ── Event passes ──────────────────────────────────────────────────────────────

/** How many passes this event has handed out (read from FileMaker — survives deploys). */
export async function eventPassCount(eventId) {
  const recs = await findTagged(['event'], eventId, (notes) => (EVENT_TAG_RE.exec(notes) || [])[1] === eventId);
  return recs.length;
}

/** Has this email already had a pass for this event? (Used, ended or switched off still counts.) */
export async function emailHasPass(eventId, email) {
  const r = await fmFindAll(LAYOUT(), [{ Token_Type: fmExactMatch('event'), Email: fmExactMatch(email), Notes: escapeFmValue(eventId) }]);
  if (!r.ok) {
    if (String(r.code) === '401') return false;   // FM 401 = no records match
    throw new Error(`FileMaker find failed: ${r.msg || r.status}`);
  }
  return r.data.some((rec) => (EVENT_TAG_RE.exec(String(rec.fieldData?.Notes || '')) || [])[1] === eventId);
}

export async function mintEventPass(eventId, hours, email) {
  return mintPrepaidCode({ type: 'event', seconds: hours * 3600, notes: `[event ${eventId}] ${hours}-hour event pass`, email });
}
