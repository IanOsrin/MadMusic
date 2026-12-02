import { Router } from 'express';
import { sendTokenEmail, sendSubscriptionWelcomeEmail, sendMixerSubscriptionEmail, sendTrialEmail, emailTransporter } from '../lib/email.js';
import { mixerPublicUrl } from '../lib/mixer-bridge.js';
import {
  paystackRequest, verifyPaystackWebhook,
  PAYSTACK_PLANS, PAYSTACK_SUBSCRIPTION_PLAN, SUBSCRIPTION_INTERVAL_DAYS,
  getSubscriptionPlanAmount, tokenTypeForPlan
} from '../lib/paystack.js';
import { handleDownloadWebhook } from './download.js';
import {
  createAccessToken,
  createSubscriptionToken,
  revokeToken,
  confirmTrialToken, TRIAL_UNCONFIRMED_DAYS
} from '../lib/token-store.js';
import { timingSafeEqualStr } from '../lib/crypto-utils.js';
import { trialConfirmSig, trialConfirmUrl } from '../lib/trial-links.js';
import { readEvent, isSubscriptionCharge, findSubscriptionRecord, linkSubscription, extendSubscription, noteCancelled } from '../lib/subscriptions.js';
import { oneFreeCode } from '../lib/free-codes.js';
import { openOffer, offerPrice, OFFER_PLAN } from '../lib/renewal-offers.js';
import { pendingPaymentsCache, processedWebhookEventsCache } from '../cache.js';
import { isStrictEmail } from '../lib/validators.js';
import { bumpTaster, cleanCampaign } from '../lib/taster-stats.js';
import { SUBSCRIPTION_DAYS_MIN, SUBSCRIPTION_DAYS_MAX } from '../lib/constants.js';
import {
  isStripeReference, createOneOffCheckout, createSubscriptionCheckout,
  verifyCheckout, normaliseSession, constructStripeEvent, readInvoice, STRIPE_PLAN_MAD, stripeRefusal,
  useStripeFor, stripeTooSmall, madMonthlyAmount, stripeUsdCents, paymentMode,
  dollarsWithheld, DOLLARS_ARE_FOR_ABROAD
} from '../lib/stripe.js';
import { visitorInAfrica, visitorCountry } from '../lib/geo.js';

// Rand is for Africa (Ian, 2026-12-01: "can we limit paystack to africa ips" → "Africa, build it").
// Only while customers have a choice (PAYMENT_GATEWAY=choice): then a visitor known to be outside
// Africa is offered, and charged, the US-dollar price on Stripe. Paystack-only mode never turns
// anyone away, and "don't know where they are" counts as allowed.
function randWithheld(req) {
  return paymentMode() === 'choice' && visitorInAfrica(req) === false;
}
const RAND_IS_FOR_AFRICA = 'Pay in Rand is for buyers in Africa. Please choose Pay in US Dollars or Euro.';
const usdDisplay = (cents) => `$${(cents / 100).toFixed(2)}`;

// Which poster or landing brought this buyer (QR posters /go?src=…, taster links): the pages send
// `via: { campaign }`. It rides in the payment's metadata so the sale can be credited on return
// (the callback below) and shows in the Paystack/Stripe dashboards. Null when none was sent.
function viaCampaign(body) {
  const v = body?.via;
  return v && typeof v === 'object' && v.campaign ? cleanCampaign(v.campaign) : null;
}

/** Where this site lives (APP_URL, else the request's own host — trust-proxy aware). */
function appBase(req) {
  const APP_BASE = (process.env.APP_URL || process.env.APP_BASE_URL || '').replace(/\/$/, '');
  return APP_BASE || `${req.protocol}://${req.get('host')}`;
}
/** Stripe fills {CHECKOUT_SESSION_ID} in on the way back; it arrives as ?reference=, like Paystack's. */
const withStripeRef = (url) => `${url}${url.includes('?') ? '&' : '?'}reference={CHECKOUT_SESSION_ID}`;

/**
 * The customer's email from a Paystack payload, or null.
 *
 * This used to fall back to the literal string 'unknown', which was then
 * handed to the mailer and written to FileMaker as the customer's address.
 * The send could only fail, and the token was left carrying a fake email that
 * breaks the account binding and the free-trial dedupe.
 *
 * Null is the honest answer. Callers must still create the token — the
 * customer has paid — and log loudly enough that it can be delivered by hand.
 */
function customerEmail(raw) {
  const trimmed = String(raw ?? '').trim();
  return isStrictEmail(trimmed) ? trimmed : null;
}

/** For notes/log lines, where a placeholder is fine and null reads badly. */
const emailLabel = (email) => email || 'NO EMAIL ON PAYMENT';

/**
 * A paid-for token nobody can be told about. Logged as one distinctive line so
 * it can be grepped out of Render and delivered manually — the alternative is
 * a silent failure that only surfaces when the customer complains.
 */
function warnUndeliverable(kind, tokenCode, ref) {
  console.error(
    `[MASS] ⚠️  MANUAL ACTION — ${kind} token ${tokenCode} has NO customer email ` +
    `(ref/sub: ${ref}). Paystack sent no address, so nothing was emailed. ` +
    `Find the customer in Paystack and send this code by hand.`
  );
}

const router = Router();

const pendingPayments = pendingPaymentsCache;
const processedWebhookEvents = processedWebhookEventsCache;

/**
 * Clamp a "days" value claimed by an external system (Paystack metadata,
 * Telkom callback, etc.) to a safe range. Anything outside the bounds is
 * coerced toward the fallback. Defends against forged or replayed metadata
 * minting absurdly long tokens.
 */
function clampDays(rawDays, fallback = 7) {
  const n = Number.parseInt(rawDays, 10);
  if (!Number.isFinite(n)) return fallback;
  if (n < SUBSCRIPTION_DAYS_MIN) return SUBSCRIPTION_DAYS_MIN;
  if (n > SUBSCRIPTION_DAYS_MAX) return SUBSCRIPTION_DAYS_MAX;
  return n;
}

router.get('/plans', (req, res) => {
  // Outside Africa (choice mode) the passes are shown at their US-dollar price, and the pages hide
  // "Pay in Rand" (randAllowed: false). The answer depends on the visitor, so it is never cached.
  const dollars = randWithheld(req);
  const plans = Object.entries(PAYSTACK_PLANS).map(([key, plan]) => ({
    id: key,
    label: plan.label,
    days: plan.days,
    display: dollars && stripeUsdCents(key) ? usdDisplay(stripeUsdCents(key)) : plan.display,
    amount: plan.amount,
    ...(dollars && stripeUsdCents(key) ? { usdCents: stripeUsdCents(key) } : {})
  }));
  res.set('Cache-Control', 'private, no-store');
  res.json({ ok: true, plans, randAllowed: !dollars });
});

// Subscription plan details (used by the UI to show the subscription option)
router.get('/subscription-plan', (req, res) => {
  const dollars = randWithheld(req) && stripeUsdCents(STRIPE_PLAN_MAD);
  res.set('Cache-Control', 'private, no-store');
  res.json({
    ok: true,
    plan: {
      code:     PAYSTACK_SUBSCRIPTION_PLAN.code,
      label:    PAYSTACK_SUBSCRIPTION_PLAN.label,
      interval: PAYSTACK_SUBSCRIPTION_PLAN.interval,
      display:  dollars ? `${usdDisplay(dollars)}/Month` : PAYSTACK_SUBSCRIPTION_PLAN.display
    }
  });
});

// The page behind an emailed discount link (lib/renewal-offers.js): may it be used, and at what price.
router.get('/offer', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  try {
    const o = await openOffer(req.query);
    if (!o.ok) return res.status(o.status).json({ ok: false, error: o.error });
    const plan = PAYSTACK_PLANS[OFFER_PLAN];
    const mode = paymentMode();
    const usd = stripeUsdCents(OFFER_PLAN);
    const rand = (c) => `R${(c / 100).toFixed(2)}`;
    res.json({
      ok: true, days: plan.days, percent: o.percent, ends: new Date(o.ends).toISOString(),
      rand: usd && (mode === 'stripe' || randWithheld(req)) ? null : { was: rand(plan.amount), now: rand(offerPrice(plan.amount, o.percent)) },
      usd: mode === 'paystack' || !usd || dollarsWithheld(req) ? null : { was: usdDisplay(usd), now: usdDisplay(offerPrice(usd, o.percent)) },
    });
  } catch (err) {
    console.error('[MASS] Offer check failed:', err?.message || err);
    res.status(502).json({ ok: false, error: 'We could not check your offer just now. Please try again in a minute.' });
  }
});

router.post('/initialize', async (req, res) => {
  try {
    const { source } = req.body;
    let { email, plan } = req.body;
    // A discount link decides the buyer, the plan and the price — nothing the browser sends does.
    let percentOff = 0;
    if (req.body.offer) {
      const o = await openOffer(req.body.offer);
      if (!o.ok) return res.status(o.status).json({ ok: false, error: o.error });
      ({ email, percent: percentOff } = o);
      plan = OFFER_PLAN;
    }
    const via = viaCampaign(req.body);

    if (!isStrictEmail(email)) {
      return res.status(400).json({ ok: false, error: 'Valid email is required' });
    }

    const selectedPlan = PAYSTACK_PLANS[plan];
    if (!selectedPlan) {
      return res.status(400).json({ ok: false, error: `Invalid plan. Choose: ${Object.keys(PAYSTACK_PLANS).join(', ')}` });
    }
    const amount = offerPrice(selectedPlan.amount, percentOff);
    const planId = percentOff ? `${plan}, ${percentOff}% off` : plan;   // shows in the code's Notes in FileMaker
    if (useStripeFor(req.body.gateway) && dollarsWithheld(req)) {
      return res.status(403).json({ ok: false, error: DOLLARS_ARE_FOR_ABROAD });
    }
    if (!useStripeFor(req.body.gateway) && randWithheld(req)) {
      console.log(`[MASS] Rand checkout refused outside Africa (${visitorCountry(req)}): plan=${plan}`);
      return res.status(403).json({ ok: false, error: RAND_IS_FOR_AFRICA, useStripe: true });
    }

    // Stripe (PAYMENT_GATEWAY=stripe, or =choice and the customer pressed "Pay in US Dollars or
    // Euro"): the same plans and return trip, at the pass's US-dollar price (lib/stripe.js).
    if (useStripeFor(req.body.gateway)) {
      const usd = stripeUsdCents(plan) && offerPrice(stripeUsdCents(plan), percentOff);
      const tooSmall = usd ? null : stripeTooSmall(amount);
      if (tooSmall) return res.status(400).json({ ok: false, error: tooSmall });
      const isMobile = source === 'mobile';
      const out = await createOneOffCheckout({
        email: email.trim().toLowerCase(),
        amountCents: usd || amount,
        currency: usd ? 'usd' : 'zar',
        name: `MAD — ${selectedPlan.label}`,
        metadata: { plan_id: planId, plan_label: selectedPlan.label, days: selectedPlan.days, source: isMobile ? 'mobile' : 'desktop', ...(via ? { via } : {}) },
        successUrl: withStripeRef(`${appBase(req)}/api/payments/callback${isMobile ? '?source=mobile' : ''}`),
        cancelUrl: `${appBase(req)}${isMobile ? '/mobile.html' : '/'}`,
      });
      console.log(`[MASS] Stripe checkout opened: ${out.reference} (${plan})`);
      if (via) bumpTaster({ kind: 'checkout', campaign: via }).catch(() => {});
      return res.json({ ok: true, authorization_url: out.url, reference: out.reference });
    }

    const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY || '';
    if (!PAYSTACK_SECRET_KEY) {
      return res.status(503).json({ ok: false, error: 'Payment system not configured' });
    }

    // Use APP_URL from env to avoid host-header injection via X-Forwarded-Host.
    // Fall back to Express's req.protocol + req.get('host'), which already
    // respects the trust-proxy setting configured in server.js.
    const APP_BASE = (process.env.APP_URL || process.env.APP_BASE_URL || '').replace(/\/$/, '');
    const callbackBase = APP_BASE
      ? `${APP_BASE}/api/payments/callback`
      : `${req.protocol}://${req.get('host')}/api/payments/callback`;
    const callbackUrl = source === 'mobile'
      ? `${callbackBase}?source=mobile`
      : callbackBase;

    const paystackPayload = {
      email: email.trim().toLowerCase(),
      amount,
      currency: 'ZAR',
      callback_url: callbackUrl,
      metadata: {
        plan_id: planId,
        plan_label: selectedPlan.label,
        days: selectedPlan.days,
        source: source === 'mobile' ? 'mobile' : 'desktop',
        ...(via ? { via } : {})
      }
    };
    // Don't log the full payload — it contains the customer email (PII).
    console.log(`[MASS] Paystack initialize: plan=${planId} amount=${amount} source=${source === 'mobile' ? 'mobile' : 'desktop'}`);

    const data = await paystackRequest('POST', '/transaction/initialize', paystackPayload);

    console.log(`[MASS] Payment initialized: ${data.data.reference} (${plan}, ${email})`);
    if (via) bumpTaster({ kind: 'checkout', campaign: via }).catch(() => {});

    res.json({
      ok: true,
      authorization_url: data.data.authorization_url,
      reference: data.data.reference
    });
  } catch (err) {
    console.error('[MASS] Payment initialization failed:', err);
    const refused = stripeRefusal(err);
    if (refused) return res.status(refused.status).json({ ok: false, error: refused.error });
    res.status(500).json({ ok: false, error: 'Failed to initialize payment' });
  }
});

// ── Free trial ────────────────────────────────────────────────────────────────
// Issues a 7-day trial token directly — no payment required.
const TRIAL_DAYS = 7;

// ABUSE FIX 2026-08-27: the token used to come back in the HTTP response, so
// the email was never verified — any invented address minted a fresh trial on
// screen. And the one-per-email check only read the JSON file, which does not
// survive every deploy, so even the SAME email could re-claim. Dedupe now
// checks FileMaker (the durable memory) as well.
//
// STRAIGHT ON, CONFIRM LATER (Ian, 2026-09-26): email-only delivery made phones
// loop — the code prompt vanished while people fetched it from their mail app,
// and a second "Start trial" hit "already used". Now the response carries a
// 1-day code, so the listener is in at once; the trial email's Confirm link
// (signed, below) extends it to TRIAL_DAYS. An invented address gets one day.
// The signed Confirm link lives in lib/trial-links.js (the reminder emails mint it too).
router.post('/trial', async (req, res) => {
  try {
    const { email } = req.body;

    if (!isStrictEmail(email)) {
      return res.status(400).json({ ok: false, error: 'Valid email is required' });
    }

    const normalisedEmail = email.trim().toLowerCase();

    // Email-only delivery makes a working transporter a hard requirement —
    // refusing loudly beats minting tokens nobody can receive.
    if (!emailTransporter) {
      console.error('[MASS] Trial refused — email transporter not configured (EMAIL_USER/EMAIL_PASS)');
      return res.status(503).json({ ok: false, error: 'Trial signup is temporarily unavailable. Please try again later.' });
    }

    // One free code per email, of any kind (lib/free-codes.js). Deleted accounts count too, so
    // "delete account, sign up again" isn't an unlimited trial generator. FM outage: JSON-only
    // check rather than blocking signups.
    const token = await oneFreeCode(normalisedEmail, () => createAccessToken(TRIAL_UNCONFIRMED_DAYS,
      `${TRIAL_DAYS}-day free trial (1 day until the email is confirmed)`, normalisedEmail, 'trial'), { allowIfFmDown: true });
    if (!token) {
      console.log(`[MASS] Trial blocked — ${normalisedEmail} has already had a free code`);
      return res.status(409).json({ ok: false, error: 'This email has already had its free access. Each email gets it once.' });
    }

    try {
      // Prices for the "keep listening" section — from the same source the checkout uses.
      // The monthly line uses the same display text the site shows (PAYSTACK_SUBSCRIPTION_DISPLAY,
      // e.g. "R29.99/Month"); left out if it carries no price.
      const monthly = /R\s?\d/.test(PAYSTACK_SUBSCRIPTION_PLAN.display || '') ? PAYSTACK_SUBSCRIPTION_PLAN.display : null;
      const plans = Object.values(PAYSTACK_PLANS).map((pl) => ({ label: pl.label, display: pl.display }));
      await sendTrialEmail(normalisedEmail, token.code, trialConfirmUrl(token.code), { plans, monthly });
    } catch (err) {
      // Undelivered token would block this email's retry forever — roll it back.
      await revokeToken(token.code, 'trial email delivery failed');
      return res.status(502).json({ ok: false, error: 'We could not send the email. Please check the address and try again.' });
    }

    console.log(`[MASS] Trial token issued: ${token.code} → ${normalisedEmail} (1 day until confirmed)`);

    // Funnel attribution (optional, client-supplied): a trial that started from
    // a taster landing (/?t=… under a YouTube video) counts against its
    // campaign in the cookie-free stats. Fire-and-forget; never blocks.
    const via = req.body?.via;
    if (via && typeof via === 'object') {
      bumpTaster({ kind: 'trial', campaign: via.campaign, track: via.t }).catch(() => {});
    }

    // Straight on: the browser stores this code and reloads signed in.
    res.json({ ok: true, sent: true, token: token.code, confirmWithinHours: TRIAL_UNCONFIRMED_DAYS * 24 });
  } catch (err) {
    console.error('[MASS] Trial token creation failed:', err);
    res.status(500).json({ ok: false, error: 'Failed to create trial token' });
  }
});

// The Confirm link in the trial email. Signed with AUTH_SECRET, so only the mailbox that
// received the email can extend the code. Answers with a small page (it's opened from a
// mail app); "Start listening" signs that device in too via /access?token=.
router.get('/trial/confirm', async (req, res) => {
  const code = String(req.query.t || '').trim().toUpperCase();
  const sig  = String(req.query.s || '');
  const page = (title, body, listen) => res.status(200).type('html').send(`<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${title} — MAD</title></head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#121212;color:#e8e8e8;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;padding:24px;box-sizing:border-box">
<div style="max-width:420px;text-align:center">
<img src="/img/Madmusiclogonew-dark.png" alt="MAD — Music Africa Direct" style="height:44px;margin-bottom:18px">
<h1 style="font-size:1.5rem;margin:0 0 10px">${title}</h1>
<p style="color:#bbb;line-height:1.5;margin:0 0 22px">${body}</p>
${listen ? `<a href="${listen}" style="display:inline-block;padding:12px 26px;border-radius:999px;background:linear-gradient(135deg,#8b5cf6,#a78bfa);color:#fff;font-weight:700;text-decoration:none">Start listening</a>` : ''}
</div></body></html>`);
  if (!/^[A-Z0-9-]{6,40}$/.test(code) || !sig || !timingSafeEqualStr(sig, trialConfirmSig(code))) {
    return page('That link didn’t work', 'Please use the Confirm button in your most recent trial email.', null);
  }
  const listen = `/access?token=${encodeURIComponent(code)}`;
  try {
    const r = await confirmTrialToken(code, TRIAL_DAYS);
    if (r.ok && r.alreadyConfirmed) return page('Already confirmed', `Your free trial is confirmed — you have the full ${TRIAL_DAYS} days.`, listen);
    if (r.ok) return page('Email confirmed', `Thanks! Your free trial now runs the full ${TRIAL_DAYS} days.`, listen);
    return page('We couldn’t confirm this trial', 'It may have ended or been cancelled. You can still buy access on the site.', '/');
  } catch (err) {
    console.error('[MASS] Trial confirm failed:', err?.message || err);
    return page('Something went wrong', 'We couldn’t confirm your email just now. Please try the link again in a minute.', null);
  }
});

// One subscription code per customer and plan (2026-10-05). Paystack's first-payment webhook
// (charge.success), its subscription.create and the listener's own return (the callback) arrive in
// the same second; each looked in FileMaker, found nothing saved yet, and made a code — one test
// payment made THREE Mad Mixer codes, only one of them linked for renewals. They now take turns per
// email + kind of plan, so whoever comes second finds the first one's record. (One process —
// cluster.js MAX_WORKERS defaults to 1; more workers would need a shared lock.)
const subscriptionLocks = new Map();
function withSubscriptionLock(email, planCode, fn) {
  const key = `${String(email || '').toLowerCase()}|${tokenTypeForPlan(planCode)}`;
  const run = (subscriptionLocks.get(key) || Promise.resolve()).then(fn);
  const tail = run.catch(() => {});
  subscriptionLocks.set(key, tail);
  tail.then(() => { if (subscriptionLocks.get(key) === tail) subscriptionLocks.delete(key); });
  return run;
}

// The welcome email for a new subscription code: a Mad Mixer plan gets the Mad Mixer email (with a
// link that opens Mad Mixer signed in), any other plan the MAD subscription email.
function sendWelcomeFor(planCode, email, code) {
  if (tokenTypeForPlan(planCode) === 'mixer') {
    const base = mixerPublicUrl();
    return sendMixerSubscriptionEmail(email, code, { openUrl: base ? `${base}/#code=${encodeURIComponent(code)}` : null });
  }
  return sendSubscriptionWelcomeEmail(email, code, PAYSTACK_SUBSCRIPTION_PLAN.label);
}

/**
 * Paystack's verify answer in the shape lib/stripe.js normaliseSession() gives a Stripe return,
 * so the callback reads one shape whichever gateway took the money.
 */
async function verifyPaystack(reference) {
  const data = await paystackRequest('GET', `/transaction/verify/${encodeURIComponent(reference)}`);
  const d = data.data || {};
  const rawStatus = d.status;
  const metadata = d.metadata || {};
  return {
    status: rawStatus === 'success' ? 'success' : (rawStatus === 'pending' || rawStatus === 'ongoing') ? 'pending' : 'failed',
    rawStatus,
    reference,
    email: customerEmail(d.customer?.email),
    metadata,
    isSubscription: metadata.payment_type === 'subscription' || !!d.plan,
    subscriptionCode: d.subscription_code || null,
    planCode: d.plan || PAYSTACK_SUBSCRIPTION_PLAN.code,
    interval: d.plan_object?.interval || 'monthly',
  };
}

/**
 * The code for a subscription's FIRST payment — exactly one per payment, whoever gets here first
 * (the listener's return, or a webhook). If a code already carries "[ref <this payment>]" in
 * FileMaker (the JSON copy doesn't survive deploys), that one is returned instead of a second.
 * from='callback' sends the welcome email fire-and-forget (never block the redirect);
 * from='webhook' waits for it.
 */
async function ensureSubscriptionCode({ reference, email, subscriptionCode, planCode, billingDays, from }) {
  return withSubscriptionLock(email, planCode, async () => {
    let existing = null;
    try {
      const rec = await findSubscriptionRecord({ email, subscriptionCode, planCode });
      if (rec && String(rec.fieldData?.Notes || '').includes(`[ref ${reference}]`)) existing = { code: rec.fieldData.Token_Code, existed: true };
    } catch (err) {
      if (from !== 'callback') throw err;   // a webhook is retried; a callback must still answer
      console.warn('[MASS] Subscription callback: FM lookup failed:', err?.message || err);
    }
    if (existing) {
      console.log(`[MASS] Subscription ${from}: token already exists for ${reference}`);
      return existing;
    }
    const made = await createSubscriptionToken(subscriptionCode, planCode, email, billingDays, reference);
    if (email) {
      const sending = Promise.resolve(sendWelcomeFor(planCode, email, made.code)).catch((err) =>
        console.error(`[MASS] ⚠️  SUBSCRIPTION EMAIL FAILED. ref=${reference} token=${made.code} email=${email} error=${err?.message || err}`));
      if (from !== 'callback') await sending;
    } else {
      warnUndeliverable('subscription', made.code, reference);
    }
    return made;
  });
}

// ── Subscription checkout ─────────────────────────────────────────────────────
// Initialises a Paystack subscription checkout (uses plan code, not amount).
router.post('/subscribe', async (req, res) => {
  try {
    const { email, source } = req.body;
    const via = viaCampaign(req.body);

    if (!isStrictEmail(email)) {
      return res.status(400).json({ ok: false, error: 'Valid email is required' });
    }
    if (useStripeFor(req.body.gateway) && dollarsWithheld(req)) {
      return res.status(403).json({ ok: false, error: DOLLARS_ARE_FOR_ABROAD });
    }
    if (!useStripeFor(req.body.gateway) && randWithheld(req)) {
      console.log(`[MASS] Rand subscription refused outside Africa (${visitorCountry(req)})`);
      return res.status(403).json({ ok: false, error: RAND_IS_FOR_AFRICA, useStripe: true });
    }

    if (useStripeFor(req.body.gateway)) {
      const tooSmall = stripeUsdCents(STRIPE_PLAN_MAD) ? null : stripeTooSmall(madMonthlyAmount());
      if (tooSmall) return res.status(400).json({ ok: false, error: tooSmall });
      const src = source === 'mobile' ? 'mobile' : 'desktop';
      const out = await createSubscriptionCheckout({
        email: email.trim().toLowerCase(),
        planCode: STRIPE_PLAN_MAD,
        metadata: { source: src, ...(via ? { via } : {}) },
        successUrl: withStripeRef(`${appBase(req)}/api/payments/callback?source=${src}&type=subscription`),
        cancelUrl: `${appBase(req)}${src === 'mobile' ? '/mobile.html' : '/'}`,
      });
      console.log(`[MASS] Stripe subscription checkout opened: ${out.reference}`);
      if (via) bumpTaster({ kind: 'checkout', campaign: via }).catch(() => {});
      return res.json({ ok: true, authorization_url: out.url, reference: out.reference });
    }

    const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY || '';
    if (!PAYSTACK_SECRET_KEY) {
      return res.status(503).json({ ok: false, error: 'Payment system not configured' });
    }

    const APP_BASE    = (process.env.APP_URL || process.env.APP_BASE_URL || '').replace(/\/$/, '');
    const callbackBase = APP_BASE
      ? `${APP_BASE}/api/payments/callback`
      : `${req.protocol}://${req.get('host')}/api/payments/callback`;
    const callbackUrl = `${callbackBase}?source=${source === 'mobile' ? 'mobile' : 'desktop'}&type=subscription`;

    const planAmount = await getSubscriptionPlanAmount();

    const paystackPayload = {
      email:        email.trim().toLowerCase(),
      amount:       planAmount,
      plan:         PAYSTACK_SUBSCRIPTION_PLAN.code,
      callback_url: callbackUrl,
      metadata: {
        payment_type: 'subscription',
        plan_code:    PAYSTACK_SUBSCRIPTION_PLAN.code,
        source:       source === 'mobile' ? 'mobile' : 'desktop',
        ...(via ? { via } : {})
      }
    };

    // Don't log the full payload — it contains the customer email (PII).
    console.log(`[MASS] Subscription initialize: plan=${PAYSTACK_SUBSCRIPTION_PLAN.code} amount=${planAmount} source=${source === 'mobile' ? 'mobile' : 'desktop'}`);
    const data = await paystackRequest('POST', '/transaction/initialize', paystackPayload);

    console.log(`[MASS] Subscription checkout initialized: ${data.data.reference} (${email})`);
    if (via) bumpTaster({ kind: 'checkout', campaign: via }).catch(() => {});
    res.json({
      ok: true,
      authorization_url: data.data.authorization_url,
      reference:         data.data.reference
    });
  } catch (err) {
    console.error('[MASS] Subscription initialization failed:', err);
    const refused = stripeRefusal(err);
    if (refused) return res.status(refused.status).json({ ok: false, error: refused.error });
    res.status(500).json({ ok: false, error: 'Failed to initialize subscription' });
  }
});

router.get('/callback', async (req, res) => {
  const { reference } = req.query;

  // Detect mobile source from a query param passed through the Paystack flow
  // (Paystack preserves query params on the callback_url)
  const mobileCallback = req.query.source === 'mobile';
  // A Mad Mixer checkout (source=mixer, opened by Mad Mixer through /internal/mixer/subscribe) goes
  // back to Mad Mixer: a paid code signs straight in there (MIXER_URL/#code=…, the same link its
  // emails use), anything else lands on Mad Mixer with ?payment=<state> for it to explain.
  const mixerBase = req.query.source === 'mixer' ? mixerPublicUrl() : '';
  const back = (query) => {
    if (mixerBase) {
      const q = new URLSearchParams(query);
      if (q.get('payment') === 'success' && q.get('token')) return res.redirect(`${mixerBase}/?payment=success#code=${encodeURIComponent(q.get('token'))}`);
      return res.redirect(`${mixerBase}/?payment=${encodeURIComponent(q.get('payment') || 'error')}`);
    }
    return res.redirect(`${mobileCallback ? '/mobile.html' : '/'}?${query}`);
  };

  if (!reference) {
    return back(`payment=error&reason=missing_reference`);
  }

  try {
    const existing = pendingPayments.get(reference);
    if (existing) {
      if (existing.processing) {
        console.log(`[MASS] Payment callback already in progress for ${reference}, redirecting to pending`);
        return back('payment=pending&reason=processing');
      }
      console.log(`[MASS] Payment callback duplicate for ${reference}, returning existing token ${existing.tokenCode}`);
      return back(`payment=success&token=${encodeURIComponent(existing.tokenCode)}`);
    }

    // Mark as in-progress immediately to block concurrent requests for the same reference
    pendingPayments.set(reference, { processing: true, timestamp: Date.now() });

    // Stripe returns carry a Checkout Session id (cs_…); everything else is a Paystack reference.
    const stripeRef = isStripeReference(reference);
    const gw = stripeRef ? 'Stripe' : 'Paystack';
    const v = stripeRef ? await verifyCheckout(reference) : await verifyPaystack(reference);

    if (v.status !== 'success') {
      pendingPayments.delete(reference);
      // Async bank authorization (e.g. FNB in-app approval) leaves the charge
      // 'pending'/'ongoing' when the browser returns — that is NOT a failure.
      // The webhook delivers the token once the bank confirms, so show "pending"
      // (and rely on the emailed token) rather than a false "failed".
      if (v.status === 'pending') {
        console.log(`[MASS] Payment ${reference} still ${v.rawStatus || 'pending'} (awaiting bank auth) — webhook will finalise`);
        return back(`payment=pending&reason=bank_auth`);
      }
      console.warn(`[MASS] Payment verification failed for ${reference}: status=${v.rawStatus || v.status}`);
      return back(`payment=failed&reason=not_successful`);
    }

    const metadata   = v.metadata || {};
    const email      = customerEmail(v.email);

    let token;

    if (v.isSubscription) {
      // ── Subscription payment ──────────────────────────────────────────────
      token = await ensureSubscriptionCode({
        reference, email,
        subscriptionCode: v.subscriptionCode,
        planCode: v.planCode,
        billingDays: SUBSCRIPTION_INTERVAL_DAYS[v.interval] || 31,
        from: 'callback',
      });
      console.log(`[MASS] Subscription checkout complete: ${reference} → token ${token.code}`);
    } else {
      // ── One-time purchase ─────────────────────────────────────────────────
      const planId = metadata.plan_id;
      const days   = clampDays(metadata.days, 7);
      token = await createAccessToken(days, `${gw} purchase: ${planId} (${emailLabel(email)}, ref: ${reference})`, email);
      // Fire-and-forget: the token is already returned in the redirect URL, so a
      // slow/failing email must not delay or hang the user's return to the app.
      if (email) {
        Promise.resolve(sendTokenEmail(email, token.code, days)).catch((err) =>
          console.error(`[MASS] ⚠️  TOKEN EMAIL FAILED. ref=${reference} token=${token.code} email=${email} error=${err?.message || err}`));
      } else {
        warnUndeliverable('access', token.code, reference);
      }
      console.log(`[MASS] Payment successful: ${reference} → token ${token.code} (${days} days)`);
    }

    pendingPayments.set(reference, {
      tokenCode: token.code,
      timestamp: Date.now()
    });

    // A sale from a QR poster / landing: credit its campaign once, here on the buyer's return.
    // Payments finished only by a webhook (buyer closed the tab, bank approval later) are not
    // counted, so this is a floor, not a total — the Paystack/Stripe metadata carries `via` too.
    if (metadata.via && !token.existed) bumpTaster({ kind: 'sale', campaign: metadata.via }).catch(() => {});

    back(`payment=success&token=${encodeURIComponent(token.code)}`);
  } catch (err) {
    console.error(`[MASS] Payment callback error for ${reference}:`, err);
    back('payment=error&reason=verification_failed');
  }
});

// Note: raw body parsing for this route is handled globally in server.js
// (app.use('/api/payments/webhook', express.raw(...))), so no need to repeat it here.
router.post('/webhook', async (req, res) => {
  try {
    const rawBody = req.body;
    const signature = req.headers['x-paystack-signature'];

    // Defence-in-depth: if anything has parsed the body upstream (the global
    // express.json mount, or a future middleware misconfig), rawBody won't be
    // a Buffer/string and HMAC can't be computed over the original bytes.
    // Reject hard — never trust a webhook that we can't cryptographically
    // verify.
    if (!Buffer.isBuffer(rawBody) && typeof rawBody !== 'string') {
      console.error('[MASS] Paystack webhook: rawBody is not Buffer/string — likely a middleware ordering bug');
      return res.status(400).json({ error: 'Webhook body must be raw bytes' });
    }

    if (!verifyPaystackWebhook(rawBody, signature)) {
      console.warn('[MASS] Paystack webhook signature verification failed');
      return res.status(401).json({ error: 'Invalid signature' });
    }

    let event;
    try {
      event = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody);
    } catch {
      console.warn('[MASS] Paystack webhook: signature verified but body is not valid JSON');
      return res.status(400).json({ error: 'Malformed JSON body' });
    }

    // ── Event-level idempotency ───────────────────────────────────────────────
    // Paystack retries unacknowledged webhooks for up to ~72h. We dedupe on
    // event.id (or fall back to event.event + data.reference + data.id when
    // the top-level id is missing on older shapes). Once we've successfully
    // processed an event, replays are a no-op.
    const eventKey =
      event.id ?? `${event.event || 'unknown'}::${event.data?.reference || ''}::${event.data?.id || ''}`;
    if (processedWebhookEvents.has(eventKey)) {
      console.log(`[MASS] Paystack webhook ${eventKey} already processed, acking`);
      return res.sendStatus(200);
    }

    const eventType = event.event;
    // Helper: mark this event as fully handled, then ack. Anything that
    // throws BEFORE ack() runs leaves the event un-marked, so Paystack will
    // retry. Anything that has ack()'d will be deduped on retry.
    const ack = () => {
      processedWebhookEvents.set(eventKey, { at: Date.now(), eventType });
      return res.sendStatus(200);
    };

    // ── subscription.create ───────────────────────────────────────────────────
    if (eventType === 'subscription.create') {
      const sub   = event.data;
      const subscriptionCode = sub.subscription_code;
      const planCode         = sub.plan?.plan_code || PAYSTACK_SUBSCRIPTION_PLAN.code;
      const email            = customerEmail(sub.customer?.email);
      const interval         = sub.plan?.interval  || 'monthly';
      const billingDays      = SUBSCRIPTION_INTERVAL_DAYS[interval] || 31;

      // The first payment (callback or charge.success) makes the code — with "sub: null", because
      // the subscription didn't exist yet. This only LINKS it (so renewals find it). It never makes a
      // code of its own any more: it arrives in the same second as the payment, and making one when
      // the payment's code wasn't saved yet is how one payment got three codes (2026-10-05). No code
      // yet → not acked, so Paystack sends it again a few minutes later, when the code exists.
      void billingDays;
      const rec = await withSubscriptionLock(email, planCode, () => findSubscriptionRecord({ email, subscriptionCode, planCode }));
      if (rec) {
        await linkSubscription(rec, subscriptionCode);
        console.log(`[MASS] Webhook subscription.create: linked sub ${subscriptionCode} to ${rec.fieldData.Token_Code}`);
        return ack();
      }
      console.log(`[MASS] Webhook subscription.create: no code yet for sub ${subscriptionCode} — asking Paystack to retry`);
      return res.status(503).json({ error: 'The payment’s code is not saved yet — retry later' });
    }

    // ── subscription.disable (cancelled or all retries exhausted) ─────────────
    if (eventType === 'subscription.disable' || eventType === 'subscription.not_renew') {
      // No more renewals will arrive, so the code simply runs out at the end of what they paid
      // for (renewals are what extend it). Just record it on the code.
      const info = readEvent(event);
      const rec = await findSubscriptionRecord(info);
      if (rec) await noteCancelled(rec, eventType === 'subscription.disable' ? 'subscription ended' : 'cancelled by customer');
      console.log(`[MASS] Webhook ${eventType}: ${info.subscriptionCode || info.email || 'unknown'}${rec ? ' → ' + rec.fieldData.Token_Code : ' (no code found)'}`);
      return ack();
    }

    // ── invoice.update: Paystack's verdict on a monthly charge ────────────────
    if (eventType === 'invoice.update' || eventType === 'invoice.payment_failed') {
      const info = readEvent(event);
      if (eventType === 'invoice.update' && info.paid) {
        const rec = await findSubscriptionRecord(info);
        if (rec) {
          await linkSubscription(rec, info.subscriptionCode);
          await extendSubscription(rec, { billingDays: SUBSCRIPTION_INTERVAL_DAYS[info.interval] || 31, paidAt: info.paidAt, reference: info.reference });
        } else {
          console.warn(`[MASS] Webhook invoice.update: paid, but no MAD code for ${info.email || info.subscriptionCode}`);
        }
      } else {
        console.warn(`[MASS] Webhook ${eventType}: monthly charge not paid for ${info.email || info.subscriptionCode}`);
      }
      return ack();
    }

    // ── charge.success ────────────────────────────────────────────────────────
    if (eventType !== 'charge.success') {
      return ack(); // Unhandled event type — ack and ignore (so Paystack doesn't retry)
    }

    const paymentData      = event.data;
    const reference        = paymentData.reference;
    const subscriptionCode = paymentData.subscription_code || null;

    if (!reference) {
      console.warn('[MASS] Paystack webhook missing reference');
      return ack();
    }

    // Subscription charge (the first month or a renewal): Paystack marks it with the plan
    // (and sometimes the subscription). Recurring charges usually carry NO subscription_code,
    // which is why these used to fall through to the one-time path below.
    const subInfo = readEvent(event);
    if (isSubscriptionCharge(subInfo)) {
      const billingDays = SUBSCRIPTION_INTERVAL_DAYS[subInfo.interval] || 31;
      // Takes its turn with the callback and subscription.create for this customer + plan (see
      // withSubscriptionLock) — otherwise all three made a code for the same payment.
      await withSubscriptionLock(subInfo.email, subInfo.planCode || PAYSTACK_SUBSCRIPTION_PLAN.code, async () => {
        const rec = await findSubscriptionRecord(subInfo);
        const firstPayment = rec && String(rec.fieldData?.Notes || '').includes(`[ref ${reference}]`);
        if (rec && !firstPayment) {
          // Renewal — extend the customer's own code (idempotent: a duplicate event changes nothing)
          await linkSubscription(rec, subInfo.subscriptionCode);
          await extendSubscription(rec, { billingDays, paidAt: subInfo.paidAt, reference });
          pendingPayments.set(reference, { tokenCode: rec.fieldData.Token_Code, timestamp: Date.now() });
          console.log(`[MASS] Webhook charge.success (renewal): ${rec.fieldData.Token_Code} extended`);
        } else if (!rec) {
          // First payment and the customer never came back to the site — make their code here.
          const planCode    = subInfo.planCode || PAYSTACK_SUBSCRIPTION_PLAN.code;
          const email       = customerEmail(subInfo.email);
          if (!pendingPayments.has(reference)) {
            const token = await createSubscriptionToken(subscriptionCode, planCode, email, billingDays, reference);
            if (email) {
              try {
                await sendWelcomeFor(planCode, email, token.code);
              } catch (err) {
                console.error(`[MASS] ⚠️  SUBSCRIPTION EMAIL FAILED. sub=${subscriptionCode} token=${token.code} error=${err?.message || err}`);
              }
            } else {
              warnUndeliverable('subscription', token.code, subscriptionCode);
            }
            pendingPayments.set(reference, { tokenCode: token.code, timestamp: Date.now() });
            console.log(`[MASS] Webhook charge.success (new sub): token ${token.code} for sub ${subscriptionCode}`);
          }
        }
      });
      return ack();
    }

    // One-time charge.success (no subscription_code)
    if (pendingPayments.has(reference)) {
      console.log(`[MASS] Webhook: payment ${reference} already processed via callback`);
      return ack();
    }

    const metadata = paymentData.metadata || {};

    // ── Download purchase (one track, or a basket of them) ────────────────────
    if (metadata.payment_type === 'download' || metadata.payment_type === 'download_basket') {
      await handleDownloadWebhook(paymentData, reference);
      return ack();
    }

    const days   = clampDays(metadata.days, 7);
    const email  = customerEmail(paymentData.customer?.email);
    const planId = metadata.plan_id || 'unknown';   // a plan id, not an address

    const token = await createAccessToken(days, `Paystack webhook: ${planId} (${emailLabel(email)}, ref: ${reference})`, email);

    if (email) {
      try {
        await sendTokenEmail(email, token.code, days);
      } catch (err) {
        console.error(`[MASS] ⚠️  TOKEN EMAIL FAILED. ref=${reference} token=${token.code} email=${email} error=${err?.message || err}`);
      }
    } else {
      warnUndeliverable('access', token.code, reference);
    }

    pendingPayments.set(reference, { tokenCode: token.code, timestamp: Date.now() });
    console.log(`[MASS] Webhook: payment ${reference} → token ${token.code} (${days} days)`);
    return ack();
  } catch (err) {
    console.error('[MASS] Paystack webhook error:', err);
    res.sendStatus(500);
  }
});

// ── Stripe webhook ────────────────────────────────────────────────────────────
// Stripe's counterpart of /webhook above (which stays — Paystack subscribers keep renewing there).
// Raw body mounted in server.js. Answers 200 only once an event is fully handled; anything that
// throws first gets a 500 and Stripe sends it again (for up to three days).
//
//   checkout.session.completed / async_payment_succeeded → the code, download or basket
//       (the safety net for a listener who never came back to the site — same as charge.success)
//   invoice.paid (billing_reason subscription_cycle)      → a renewal extends the customer's code
//   customer.subscription.updated (cancel at period end) → noted on the code
//   customer.subscription.deleted                        → noted; the code runs out at its expiry
router.post('/stripe-webhook', async (req, res) => {
  const rawBody = req.body;
  if (!Buffer.isBuffer(rawBody) && typeof rawBody !== 'string') {
    console.error('[MASS] Stripe webhook: rawBody is not Buffer/string — likely a middleware ordering bug');
    return res.status(400).json({ error: 'Webhook body must be raw bytes' });
  }
  const event = constructStripeEvent(rawBody, req.headers['stripe-signature']);
  if (!event) return res.status(400).json({ error: 'Invalid signature' });

  const eventKey = `stripe:${event.id}`;
  if (processedWebhookEvents.has(eventKey)) return res.sendStatus(200);
  const ack = () => {
    processedWebhookEvents.set(eventKey, { at: Date.now(), eventType: event.type });
    return res.sendStatus(200);
  };
  const obj = event.data?.object || {};

  try {
    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded': {
        const v = normaliseSession(obj);
        // A delayed payment method still clearing: async_payment_succeeded will follow.
        if (v.status !== 'success') {
          console.log(`[MASS] Stripe ${event.type}: ${v.reference} not paid yet (${obj.payment_status})`);
          return ack();
        }
        await fulfilStripeSession(v);
        return ack();
      }

      case 'invoice.paid': {
        const info = readInvoice(obj);
        if (!info.subscriptionCode) return ack();                        // not a subscription invoice
        if (info.billingReason === 'subscription_create') return ack();  // month one: the checkout made the code
        await withSubscriptionLock(info.email, info.planCode, async () => {
          const rec = await findSubscriptionRecord(info);
          if (!rec) {
            console.warn(`[MASS] Stripe invoice.paid: paid, but no MAD code for ${info.email || info.subscriptionCode}`);
            return;
          }
          await linkSubscription(rec, info.subscriptionCode);
          await extendSubscription(rec, { billingDays: SUBSCRIPTION_INTERVAL_DAYS.monthly, paidAt: info.paidAt, reference: info.reference });
        });
        return ack();
      }

      case 'invoice.payment_failed': {
        const info = readInvoice(obj);
        console.warn(`[MASS] Stripe invoice.payment_failed: monthly charge not paid for ${info.email || info.subscriptionCode} (Stripe retries; the code runs out at its expiry if it never succeeds)`);
        return ack();
      }

      case 'customer.subscription.updated':
      case 'customer.subscription.deleted': {
        const md = obj.metadata || {};
        const cancelling = event.type === 'customer.subscription.deleted'
          || (obj.cancel_at_period_end === true && event.data?.previous_attributes?.cancel_at_period_end === false);
        if (!cancelling) return ack();
        const rec = await findSubscriptionRecord({ email: md.email || null, subscriptionCode: obj.id, planCode: md.plan_code || null });
        if (rec) await noteCancelled(rec, event.type === 'customer.subscription.deleted' ? 'subscription ended' : 'cancelled by customer');
        console.log(`[MASS] Stripe ${event.type}: ${obj.id}${rec ? ' → ' + rec.fieldData.Token_Code : ' (no code found)'}`);
        return ack();
      }

      default:
        return ack();   // not one we use — acknowledge so Stripe doesn't resend it
    }
  } catch (err) {
    console.error(`[MASS] Stripe webhook error (${event.type} ${event.id}):`, err);
    return res.sendStatus(500);
  }
});

/** A paid Checkout Session, delivered by webhook: whatever the return trip would have made. */
async function fulfilStripeSession(v) {
  const { reference, metadata } = v;
  const email = customerEmail(v.email);

  if (v.isSubscription) {
    const made = await ensureSubscriptionCode({
      reference, email, subscriptionCode: v.subscriptionCode, planCode: v.planCode,
      billingDays: SUBSCRIPTION_INTERVAL_DAYS.monthly, from: 'webhook',
    });
    pendingPayments.set(reference, { tokenCode: made.code, timestamp: Date.now() });
    console.log(`[MASS] Stripe webhook (subscription): ${reference} → ${made.code}${made.existed ? ' (already made)' : ''}`);
    return;
  }

  if (metadata.payment_type === 'download' || metadata.payment_type === 'download_basket') {
    await handleDownloadWebhook({ metadata, customer: { email: v.email || '' } }, reference);
    return;
  }
  // Ringtones are recorded by their own return trip (routes/ringtone.js) — nothing to make here.
  if (metadata.payment_type === 'ringtone') return;

  if (pendingPayments.has(reference)) {
    console.log(`[MASS] Stripe webhook: payment ${reference} already processed via callback`);
    return;
  }
  const days = clampDays(metadata.days, 7);
  const token = await createAccessToken(days, `Stripe webhook: ${metadata.plan_id || 'unknown'} (${emailLabel(email)}, ref: ${reference})`, email);
  if (email) {
    try { await sendTokenEmail(email, token.code, days); }
    catch (err) { console.error(`[MASS] ⚠️  TOKEN EMAIL FAILED. ref=${reference} token=${token.code} email=${email} error=${err?.message || err}`); }
  } else {
    warnUndeliverable('access', token.code, reference);
  }
  pendingPayments.set(reference, { tokenCode: token.code, timestamp: Date.now() });
  console.log(`[MASS] Stripe webhook: payment ${reference} → token ${token.code} (${days} days)`);
}

export default router;
