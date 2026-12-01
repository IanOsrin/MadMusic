/**
 * lib/paystack.js — Paystack client and plan definitions.
 * No dependencies on other app modules (env vars + node:crypto only).
 */

import { createHmac } from 'node:crypto';
import { safeFetch } from '../fm-client.js';
import { timingSafeEqualStr } from './crypto-utils.js';

// ── Config ───────────────────────────────────────────────────────────────────
const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY || '';
const PAYSTACK_BASE_URL   = 'https://api.paystack.co';

// ── One-time plans — single source of truth ───────────────────────────────────
// One pass and the monthly subscription (Ian, 2026-12-01: "we are going to lose the 1 day and
// 7 day options, all we will offer is the 30 day option and Subscription"). A 1-day or 7-day
// payment already under way still gets its code: the webhook and callback read the days from the
// payment itself, not from this list.
export const PAYSTACK_PLANS = {
  '30-day': { amount: 2999,  label: '30 Day Access', days: 30, display: 'R29.99' }
};

// ── Subscription plan ─────────────────────────────────────────────────────────
export const PAYSTACK_SUBSCRIPTION_PLAN = {
  code:     process.env.PAYSTACK_SUBSCRIPTION_PLAN_CODE || 'PLN_ezhggydgyrllxir',
  label:    'Monthly Subscription',
  interval: 'monthly',
  display:  process.env.PAYSTACK_SUBSCRIPTION_DISPLAY  || 'Monthly',
  // Amount in kobo/cents — set via env var or fetched from Paystack at runtime
  amount:   process.env.PAYSTACK_SUBSCRIPTION_AMOUNT
            ? parseInt(process.env.PAYSTACK_SUBSCRIPTION_AMOUNT, 10)
            : null
};

// ── Mad Mixer plan (2026-10-05) ───────────────────────────────────────────────
// Its own Paystack plan (R99/month). A payment on it makes a 'mixer' code (lib/mixer-plans.js:
// opens Mad Mixer, never MAD streaming) instead of a 'subscription' one. Off until
// PAYSTACK_MIXER_PLAN_CODE is set — the test site uses the TEST-mode plan's code.
export const PAYSTACK_MIXER_PLAN = {
  code:    () => String(process.env.PAYSTACK_MIXER_PLAN_CODE || '').trim(),
  label:   'Mad Mixer',
  display: 'R99/month',
  amount:  9900,   // cents; Paystack bills the plan's own amount when `plan` is sent
};

/** The MAD code type a payment on this Paystack plan makes. */
export function tokenTypeForPlan(planCode) {
  const p = String(planCode || '').trim();
  if (p === 'stripe:mixer') return 'mixer';      // lib/stripe.js STRIPE_PLAN_MIXER
  const mixer = PAYSTACK_MIXER_PLAN.code();
  return mixer && p === mixer ? 'mixer' : 'subscription';
}

// Cache for plan amount fetched from Paystack (avoids repeated API calls)
let _cachedPlanAmount = null;

/**
 * Returns the subscription plan's amount in Paystack's lowest currency unit.
 * Uses PAYSTACK_SUBSCRIPTION_AMOUNT env var if set, otherwise fetches from
 * Paystack's plan API and caches the result.
 */
export async function getSubscriptionPlanAmount() {
  if (PAYSTACK_SUBSCRIPTION_PLAN.amount) return PAYSTACK_SUBSCRIPTION_PLAN.amount;
  if (_cachedPlanAmount) return _cachedPlanAmount;
  const data = await paystackRequest('GET', `/plan/${PAYSTACK_SUBSCRIPTION_PLAN.code}`);
  _cachedPlanAmount = data.data.amount;
  return _cachedPlanAmount;
}

// Maps Paystack interval strings to days (used when extending subscription expiry)
export const SUBSCRIPTION_INTERVAL_DAYS = {
  daily:      2,   // +1 buffer
  weekly:     8,
  monthly:    31,
  biannually: 185,
  annually:   366
};

// ── API client ────────────────────────────────────────────────────────────────

export async function paystackRequest(method, endpoint, body) {
  if (!PAYSTACK_SECRET_KEY) {
    throw new Error('PAYSTACK_SECRET_KEY not configured');
  }
  const url     = `${PAYSTACK_BASE_URL}${endpoint}`;
  const options = {
    method,
    headers: {
      'Authorization': `Bearer ${PAYSTACK_SECRET_KEY}`,
      'Content-Type':  'application/json'
    },
    timeout: 30000
  };
  if (body) options.body = JSON.stringify(body);
  const response = await safeFetch(url, options);
  // Read the body ONCE as text so the raw text is still available for logging if
  // JSON parsing fails (the body stream can only be consumed once — calling
  // response.text() after response.json() would always fail on an empty stream).
  const text = await response.text().catch(() => '(unreadable)');
  let data;
  try {
    data = JSON.parse(text);
  } catch (parseErr) {
    console.error(`[Paystack] Non-JSON response (${response.status}):`, text);
    throw new Error(`Paystack API error: ${response.status} ${response.statusText}`, { cause: parseErr });
  }
  if (!response.ok) {
    console.error(`[Paystack] API error ${response.status}:`, JSON.stringify(data));
    throw new Error(`Paystack API error: ${data.message || response.statusText}`);
  }
  return data;
}

/**
 * Verify a Paystack webhook signature.
 *
 * Security-critical:
 *  - rawBody MUST be the unparsed Buffer (or string) of the request body.
 *    If express.json has already parsed it into an Object, HMAC will be
 *    computed over a re-serialised payload and verification will *appear*
 *    to fail safely (return false) — but if signature is somehow valid
 *    over a parsed shape, that's an exploit. We hard-reject anything that
 *    isn't a Buffer or a string.
 *  - Comparison uses timingSafeEqualStr so an attacker can't byte-by-byte
 *    guess the signature by measuring server response time.
 */
export function verifyPaystackWebhook(rawBody, signature) {
  if (!PAYSTACK_SECRET_KEY) return false;
  if (typeof signature !== 'string' || signature.length === 0) return false;
  if (rawBody == null) return false;
  if (!Buffer.isBuffer(rawBody) && typeof rawBody !== 'string') {
    // Guards against the classic foot-gun where express.json() parses the
    // body before the webhook handler sees it.
    console.warn('[Paystack] webhook rawBody is not a Buffer or string; refusing to verify');
    return false;
  }
  const hash = createHmac('sha512', PAYSTACK_SECRET_KEY)
    .update(rawBody)
    .digest('hex');
  return timingSafeEqualStr(hash, signature);
}
