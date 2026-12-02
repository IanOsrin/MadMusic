/**
 * lib/pass-renewals.js — one email when a free pass or free card has ended: keep listening, with the
 * event's discount when it has one (lib/renewal-offers.js).
 *
 * The trial reminders (lib/trial-reminders.js) are the pattern: hourly on the first worker, a Notes
 * marker written BEFORE the email so nobody gets it twice, never to an email with a live paid code.
 * Off unless PASS_RENEWALS_ENABLED=true — set it on the LIVE service only, both sites share one
 * FileMaker. PASS_RENEWALS_DRY_RUN=true logs who would be emailed and changes nothing.
 * PASS_RENEWALS_PER_HOUR (default 200) is the cap: keep it inside the mail account's own limit.
 */
import { fmFindAll, fmUpdateRecord } from '../fm-client.js';
import { fmExactMatch } from './validators.js';
import { fmToDate } from './subscriptions.js';
import { GIVEAWAY_TYPES, isGiveaway } from './giveaways.js';
import { PAYSTACK_PLANS } from './paystack.js';
import { paymentMode, stripeUsdCents } from './stripe.js';
import { hasPaidAccess, toFm } from './trial-reminders.js';
import { offerFor, offerPrice, offerUrl, OFFER_PLAN } from './renewal-offers.js';
import { sendPassRenewalEmail } from './email.js';

const LAYOUT = () => process.env.FM_TOKENS_LAYOUT || 'API_Access_Tokens';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const WINDOW_MS = 5 * DAY;        // ended within the last 5 days; a crowd takes more than one run
const MARKER = '[pass-renewal';

const perRun = () => {
  const n = Number.parseInt(process.env.PASS_RENEWALS_PER_HOUR, 10);
  return Number.isInteger(n) && n > 0 ? n : 200;
};

/** Has this free code ended, and not had its email yet? Pure. */
export function isDue(fieldData, now = Date.now()) {
  const f = fieldData || {};
  if (!isGiveaway(f.Token_Type) || String(f.Active) !== '1' || !String(f.Email || '').trim()) return false;
  const ended = now - (fmToDate(f.Expiration_Date)?.getTime() ?? NaN);
  return ended >= 0 && ended <= WINDOW_MS && !String(f.Notes || '').includes(MARKER);
}

const rand = (cents) => `R${(cents / 100).toFixed(2)}`;

export async function runPassRenewals({ dryRun = false, now = Date.now(), log = console } = {}) {
  const summary = { checked: 0, due: 0, sent: 0, skipped: 0, failed: 0 };
  const range = `${toFm(now - WINDOW_MS)}...${toFm(now)}`;
  const found = await fmFindAll(LAYOUT(), [...GIVEAWAY_TYPES].map((t) => ({
    Token_Type: fmExactMatch(t), Active: '1', Expiration_Date: range,
  })), { pageSize: 500, maxRecords: 20000 });
  if (!found.ok) {
    if (String(found.code) === '401') return summary;
    throw new Error(`pass lookup failed: ${found.msg || found.status}`);
  }
  const due = found.data.filter((rec) => isDue(rec.fieldData, now))
    .sort((a, b) => fmToDate(a.fieldData.Expiration_Date) - fmToDate(b.fieldData.Expiration_Date));   // oldest first
  Object.assign(summary, { checked: found.data.length, due: due.length });

  for (const rec of due.slice(0, perRun())) {
    const f = rec.fieldData;
    const email = String(f.Email).trim().toLowerCase();
    try {
      if (await hasPaidAccess(email, now)) { summary.skipped += 1; continue; }
      if (dryRun) continue;
      const offer = offerFor(f.Notes);
      const full = PAYSTACK_PLANS[OFFER_PLAN].amount;
      const usd = stripeUsdCents(OFFER_PLAN);
      await fmUpdateRecord(LAYOUT(), rec.recordId, { Notes: `${f.Notes || ''} ${MARKER} ${new Date(now).toISOString().slice(0, 10)}]`.trim() });
      const ends = offer ? now + offer.days * DAY : null;
      await sendPassRenewalEmail(email, {
        price: rand(full),
        offer: offer && {
          percent: offer.percent,
          price: rand(offerPrice(full, offer.percent)),
          usd: usd && paymentMode() !== 'paystack' ? `$${(offerPrice(usd, offer.percent) / 100).toFixed(2)}` : null,
          url: offerUrl(f.Token_Code, offer.percent, ends),
          endsText: new Date(ends).toLocaleDateString('en-GB', { timeZone: 'Africa/Johannesburg', weekday: 'long', day: 'numeric', month: 'long' }),
        },
      });
      summary.sent += 1;
    } catch (err) {
      summary.failed += 1;
      log.error(`[MASS] ⚠️  Pass renewal for ${f.Token_Code} failed: ${err?.message || err}`);
    }
  }
  if (due.length > perRun()) log.warn(`[MASS] Pass renewals: ${due.length} due, ${perRun()} this run — the rest go next hour`);
  return summary;
}

export function startPassRenewals() {
  if (process.env.PASS_RENEWALS_ENABLED !== 'true') return false;
  if ((process.env.WORKER_INDEX ?? '0') !== '0') return false;
  const dryRun = process.env.PASS_RENEWALS_DRY_RUN === 'true';
  let running = false;
  const run = async () => {
    if (running) return;          // a slow mail server must not let two runs overlap
    running = true;
    try {
      const s = await runPassRenewals({ dryRun });
      console.log(`[MASS] Pass renewals${dryRun ? ' (DRY RUN)' : ''}: checked ${s.checked}, due ${s.due}, sent ${s.sent}, skipped ${s.skipped}, failed ${s.failed}`);
    } catch (err) {
      console.error('[MASS] Pass renewals run failed:', err?.message || err);
    } finally { running = false; }
  };
  setTimeout(run, 5 * 60 * 1000).unref();
  setInterval(run, HOUR).unref();
  console.log(`[MASS] Pass renewals scheduled hourly${dryRun ? ' (DRY RUN — nothing is written or sent)' : ''}`);
  return true;
}
