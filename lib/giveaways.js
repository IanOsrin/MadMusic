/**
 * lib/giveaways.js — access codes that were GIVEN AWAY, not sold.
 *
 * Ian (2026-12-02, for The Vault's free cards): "these types of freebie vouchers are recorded
 * when playing so we do not pay royalties on give aways". Every full play on one of these codes
 * is saved in Stream_Events with PlaybackMode GIVEAWAY (routes/access.js), so whatever works out
 * royalties can leave it out. A cash card ('voucher') was paid for: its plays stay FULL.
 * Trials are not in this list (nobody has asked for them to be).
 */
export const GIVEAWAY_TYPES = new Set(['giveaway', 'event']);

export const isGiveaway = (type) => GIVEAWAY_TYPES.has(String(type || '').trim().toLowerCase());
