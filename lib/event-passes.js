/**
 * lib/event-passes.js — the signed link behind an event's QR code.
 *
 * Ian (2026-12-01, "Yes, build them too"): one QR at an event; anyone who scans gets a free pass
 * (e.g. 48 hours) until the end date or until the use limit is reached. A limit of 0 means no limit
 * (Ian, for Black Coffee at the Grand Parade: "To unlimited users") — then only the last day ends it.
 *
 * The event's rules travel IN the link, signed with AUTH_SECRET, so nothing has to be stored to
 * create one and nobody can edit the numbers:
 *   /pass?e=<event>&h=<hours>&u=<last day, YYYY-MM-DD>&m=<limit>&s=<signature>
 * How many passes an event has given is read back from FileMaker (lib/voucher-cards.js). To end
 * an event early, add its name to EVENT_PASSES_OFF (comma-separated) on Render.
 */
import crypto from 'node:crypto';
import { timingSafeEqualStr } from './crypto-utils.js';

export const PASS_HOURS_MAX = 720;   // 30 days (Ian, 2026-12-02: The Vault's one QR code gives each buyer 30 days)
export const ONE_PER_EMAIL_OVER_HOURS = 168;   // a pass longer than a week: one per email (Ian, 2026-12-02, for The Vault: "Yes, one per email")
export const PASS_LIMIT_MAX = 5000;   // a numeric limit tops out here; 0 means no limit at all

const EVENT_RE = /^[a-z0-9-]{2,30}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const cleanEventId = (raw) => {
  const e = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30);
  return EVENT_RE.test(e) ? e : null;
};

const sig = ({ e, h, u, m }) => crypto.createHmac('sha256', process.env.AUTH_SECRET || '')
  .update(`event-pass:${e}|${h}|${u}|${m}`).digest('base64url').slice(0, 22);

/** The last moment a pass can be claimed: the end of `u` in South Africa (UTC+2). */
export const claimDeadline = (u) => new Date(`${u}T23:59:59+02:00`);

/** Check and normalise the four rules. Returns { ok, pass } or { ok:false, error }. */
export function readRules({ e, h, u, m }) {
  const event = cleanEventId(e);
  if (!event || event !== String(e || '')) return { ok: false, error: 'Event names are 2–30 lower-case letters, digits or dashes.' };
  const hours = Number(h), limit = Number(m);
  if (!Number.isInteger(hours) || hours < 1 || hours > PASS_HOURS_MAX) return { ok: false, error: `A pass lasts 1 to ${PASS_HOURS_MAX} hours.` };
  if (!Number.isInteger(limit) || limit < 0 || limit > PASS_LIMIT_MAX) return { ok: false, error: `The limit is 1 to ${PASS_LIMIT_MAX} passes, or 0 for no limit.` };
  const until = String(u || '');
  if (!DATE_RE.test(until) || Number.isNaN(claimDeadline(until).getTime())) return { ok: false, error: 'The last day must be a date (YYYY-MM-DD).' };
  return { ok: true, pass: { e: event, h: hours, u: until, m: limit } };
}

/** The signed query string for an event's QR code. */
export function signPass(rules) {
  const r = readRules(rules);
  if (!r.ok) return r;
  const p = r.pass;
  return { ok: true, pass: p, query: new URLSearchParams({ e: p.e, h: String(p.h), u: p.u, m: String(p.m), s: sig(p) }).toString() };
}

const switchedOff = (event) => String(process.env.EVENT_PASSES_OFF || '')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean).includes(event);

/**
 * May this link hand out a pass now? (Before counting — the count is the caller's FileMaker read.)
 * Returns { ok, pass } or { ok:false, status, error }.
 */
export function checkPassLink(q, now = new Date()) {
  const r = readRules(q);
  if (!r.ok) return { ok: false, status: 400, error: 'This event link is not valid.' };
  const given = String(q.s || '');
  if (!given || !timingSafeEqualStr(given, sig(r.pass))) return { ok: false, status: 400, error: 'This event link is not valid.' };
  if (now > claimDeadline(r.pass.u)) return { ok: false, status: 410, error: 'This event’s free passes have ended.' };
  if (switchedOff(r.pass.e)) return { ok: false, status: 410, error: 'This event’s free passes have ended.' };
  return { ok: true, pass: r.pass };
}
