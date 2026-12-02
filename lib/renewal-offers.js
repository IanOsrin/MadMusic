/**
 * lib/renewal-offers.js — "X% off your next 30 days", for someone whose free pass has ended.
 *
 * Ian (2026-12-02): "when the time has expired we must send an email to the client offering to renew,
 * also we can offer 1st month special 50% off" … off the "30-day pass". The discount belongs to the
 * event (EVENT_LINKS, lib/event-links.js: `offer=50, offerdays=7`), so it can change after the QR code
 * is printed; a change applies to emails sent from then on, and an offer already sent is honoured.
 *
 * The emailed link is /offer?c=<code>&p=<percent>&x=<ends, epoch seconds>&s=<signature>: signed with
 * AUTH_SECRET, so nobody can raise the discount or move the date. It is for one person: the email on
 * that free code is the buyer, whatever the browser says. And for one purchase: an email with a live
 * paid code is refused, and a 30-day pass outlasts any offer (OFFER_DAYS_MAX = 30).
 */
import crypto from 'node:crypto';
import { fmFindRecords } from '../fm-client.js';
import { fmExactMatch } from './validators.js';
import { timingSafeEqualStr } from './crypto-utils.js';
import { isGiveaway } from './giveaways.js';
import { hasPaidAccess } from './trial-reminders.js';
import { APP_BASE_URL } from './trial-links.js';
import { eventRules } from './event-links.js';

export const OFFER_PLAN = '30-day';
const PERCENT_MAX = 80;          // the dollar price must stay above Stripe's 50 cents
const OFFER_DAYS_DEFAULT = 7;
const OFFER_DAYS_MAX = 30;

const whole = (raw, min, max) => {
  const n = /^\d{1,3}$/.test(String(raw ?? '').trim()) ? Number(raw) : NaN;
  return n >= min && n <= max ? n : null;
};

/** The event (or card batch) a free code came from, as EVENT_LINKS names it. */
const sourceOf = (notes) => {
  const m = /\[event ([a-z0-9-]{2,30})\]|\[card ([A-Z0-9]{1,10}) #/.exec(String(notes || ''));
  return m ? (m[1] || m[2]).toLowerCase() : '';
};

/** { percent, days } for the code these Notes belong to, or null when there is no (valid) offer. */
export function offerFor(notes) {
  const rules = eventRules(sourceOf(notes));
  if (!rules) return null;
  const percent = whole(rules.offer, 1, PERCENT_MAX);
  return percent ? { percent, days: whole(rules.offerdays, 1, OFFER_DAYS_MAX) || OFFER_DAYS_DEFAULT } : null;
}

export const offerPrice = (cents, percent) => Math.round(cents * (100 - percent) / 100);

const sig = (c, p, x) => crypto.createHmac('sha256', process.env.AUTH_SECRET || '')
  .update(`renewal-offer:${c}|${p}|${x}`).digest('base64url').slice(0, 32);

export function offerUrl(code, percent, endsMs) {
  const x = Math.floor(endsMs / 1000);
  return `${APP_BASE_URL()}/offer?${new URLSearchParams({ c: code, p: String(percent), x: String(x), s: sig(code, percent, x) })}`;
}

/**
 * May this link be used now? Returns { ok, email, code, percent, ends } or { ok:false, status, error }.
 * Throws when FileMaker cannot answer.
 */
export async function openOffer(q, now = Date.now()) {
  const code = String(q?.c || '').trim().toUpperCase();
  const percent = whole(q?.p, 1, PERCENT_MAX);
  const x = Number(q?.x);
  if (!/^[A-Z0-9-]{6,40}$/.test(code) || !percent || !Number.isInteger(x) || !timingSafeEqualStr(String(q?.s || ''), sig(code, percent, x))) {
    return { ok: false, status: 400, error: 'This offer link is not complete. Please open it from the email again.' };
  }
  if (now > x * 1000) return { ok: false, status: 410, error: 'This offer has ended.' };
  const r = await fmFindRecords(process.env.FM_TOKENS_LAYOUT || 'API_Access_Tokens', [{ Token_Code: fmExactMatch(code) }], { limit: 1 });
  if (!r.ok && String(r.code) !== '401') throw new Error(`FileMaker find failed: ${r.msg || r.status}`);
  const f = (r.ok && r.data[0]?.fieldData) || {};
  const email = String(f.Email || '').trim().toLowerCase();
  if (!isGiveaway(f.Token_Type) || String(f.Active) !== '1' || !email) return { ok: false, status: 410, error: 'This offer has ended.' };
  if (await hasPaidAccess(email, now)) return { ok: false, status: 409, error: 'You already have MAD. Enjoy the music!' };
  return { ok: true, email, code, percent, ends: x * 1000 };
}
