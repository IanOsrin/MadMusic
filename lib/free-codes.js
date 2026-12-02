/**
 * lib/free-codes.js — one free code per email, whatever kind it is.
 *
 * Ian (2026-12-02): "can we also ensure an email can only get 1 free token of any kind". The free
 * kinds are the 7-day trial, an event or shop pass, a free card, and the Mad Mixer free split. A
 * card sold for cash ('voucher') and every paid plan are not free and are never refused here.
 *
 * What counts as "already had one":
 *   trial / mixer-trial   while Active=1. Switching one off in FileMaker lets that email try again,
 *                         and a trial whose email could not be sent (revoked, Active=0) doesn't count.
 *   event / giveaway      always — used, ended or switched off.
 *   a deleted account     by its one-way fingerprint (the email itself is gone from the row).
 * The email's plain spelling and its canonical one (no dots or +tags on gmail) are both looked for.
 *
 * The code the email already has is never returned: emails are not verified at this point, so that
 * would hand a stranger who types the address the owner's account.
 */
import { fmFindRecords } from '../fm-client.js';
import { findTrialTokenByEmail } from './token-store.js';
import { wasAccountDeleted } from './account-delete.js';
import { GIVEAWAY_TYPES } from './giveaways.js';
import { MIXER_TRIAL_TYPE } from './mixer-plans.js';
import { canonicalizeEmail, fmExactMatch } from './validators.js';

const LAYOUT = () => process.env.FM_TOKENS_LAYOUT || 'API_Access_Tokens';
const TRIAL_TYPES = ['trial', MIXER_TRIAL_TYPE];

const queues = new Map();   // key → tail promise

/** Run `fn` after whatever else is running under the same key (one process: cluster.js MAX_WORKERS = 1). */
export function inTurn(key, fn) {
  const run = (queues.get(key) || Promise.resolve()).then(fn);
  const tail = run.catch(() => {});
  queues.set(key, tail);
  tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return run;
}

/** Throws when FileMaker cannot answer. */
async function freeCodeInFM(email) {
  const spellings = [...new Set([email, canonicalizeEmail(email)])];
  const queries = spellings.flatMap((e) => [
    ...TRIAL_TYPES.map((t) => ({ Email: fmExactMatch(e), Token_Type: fmExactMatch(t), Active: '1' })),
    ...[...GIVEAWAY_TYPES].map((t) => ({ Email: fmExactMatch(e), Token_Type: fmExactMatch(t) })),
  ]);
  const r = await fmFindRecords(LAYOUT(), queries, { limit: 1 });
  if (r.ok) return r.data.length > 0;
  if (String(r.code) === '401') return false;   // FM 401 = no records match
  throw new Error(`FileMaker find failed: ${r.msg || r.status}`);
}

async function hasHadFreeCode(email, { allowIfFmDown }) {
  for (const type of TRIAL_TYPES) if (await findTrialTokenByEmail(email, type)) return true;
  try {
    const [had, deleted] = await Promise.all([freeCodeInFM(email), wasAccountDeleted(email)]);
    return had || deleted;
  } catch (err) {
    if (!allowIfFmDown) throw err;
    console.error('[free-codes] FileMaker check failed — JSON-only check in effect:', err?.message || err);
    return false;
  }
}

/**
 * Run `make` (which gives this email a free code) unless the email has already had one; then the
 * answer is null. Two requests for one email take turns, so both can't get through.
 * `allowIfFmDown`: the trials' long-standing choice — when FileMaker can't answer, check the JSON
 * copy only rather than block sign-ups. Without it the FileMaker error is thrown and nothing is given.
 */
export function oneFreeCode(rawEmail, make, { allowIfFmDown = false } = {}) {
  const email = String(rawEmail || '').trim().toLowerCase();
  return inTurn(`free:${canonicalizeEmail(email)}`, async () => (
    (await hasHadFreeCode(email, { allowIfFmDown })) ? null : make()
  ));
}
