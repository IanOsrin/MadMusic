import { describe, it, expect, beforeAll } from 'vitest';
import { createHmac } from 'node:crypto';

let verifyPaystackWebhook;
let PAYSTACK_PLANS;

beforeAll(async () => {
  // Module is loaded after setup.js has populated PAYSTACK_SECRET_KEY
  const mod = await import('../../lib/paystack.js');
  verifyPaystackWebhook = mod.verifyPaystackWebhook;
  PAYSTACK_PLANS = mod.PAYSTACK_PLANS;
});

function sign(raw, secret = process.env.PAYSTACK_SECRET_KEY) {
  return createHmac('sha512', secret).update(raw).digest('hex');
}

describe('verifyPaystackWebhook', () => {
  it('accepts a correctly-signed payload', () => {
    const raw = JSON.stringify({ event: 'charge.success', data: { reference: 'ref_1' } });
    const sig = sign(raw);
    expect(verifyPaystackWebhook(raw, sig)).toBe(true);
  });

  it('rejects a tampered payload', () => {
    const raw = JSON.stringify({ event: 'charge.success', data: { reference: 'ref_1' } });
    const sig = sign(raw);
    const tampered = JSON.stringify({ event: 'charge.success', data: { reference: 'ref_2' } });
    expect(verifyPaystackWebhook(tampered, sig)).toBe(false);
  });

  it('rejects on missing signature', () => {
    expect(verifyPaystackWebhook('{}', null)).toBe(false);
    expect(verifyPaystackWebhook('{}', '')).toBe(false);
    expect(verifyPaystackWebhook('{}', undefined)).toBe(false);
  });

  it('handles Buffer input (raw express body)', () => {
    const raw = Buffer.from(JSON.stringify({ a: 1 }), 'utf8');
    const sig = createHmac('sha512', process.env.PAYSTACK_SECRET_KEY).update(raw).digest('hex');
    expect(verifyPaystackWebhook(raw, sig)).toBe(true);
  });
});

describe('PAYSTACK_PLANS catalogue', () => {
  // Ian, 2026-12-01: "we are going to lose the 1 day and 7 day options, all we will offer is the
  // 30 day option and Subscription".
  it('offers only the 30-day pass (the monthly subscription is its own plan)', () => {
    expect(Object.keys(PAYSTACK_PLANS)).toEqual(['30-day']);
    expect(PAYSTACK_PLANS['30-day'].amount).toBe(2999);
  });

  // amount is what Paystack charges; display is only the label on the card.
  // They drifted apart once and the card would then advertise one price and
  // bill another, so pin the pair rather than the number alone.
  it('displays the price it actually charges', () => {
    for (const [key, plan] of Object.entries(PAYSTACK_PLANS)) {
      const shown = Number(String(plan.display).replace(/[^0-9.]/g, ''));
      expect(Math.round(shown * 100), `${key} display ${plan.display} vs amount ${plan.amount}`)
        .toBe(plan.amount);
    }
  });
});
