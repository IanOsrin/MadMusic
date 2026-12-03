/**
 * lib/event-links.js — the short address printed on an event's QR code: /e/<event>.
 *
 * Ian (2026-12-02): the QR has to go to the printers before the album it should open exists. So the
 * printed code holds only /e/black-coffee, and everything behind it is a setting that can change
 * after printing — the free hours, the last day, the limit, and the album people land on:
 *
 *   EVENT_LINKS="black-coffee: hours=72, until=2026-12-16, limit=0, album=CDGMP 123; other: hours=48, until=2026-12-31"
 *
 * (on Render; `limit` and `album` may be left out — no limit, and the home page. `offer=50, offerdays=7`
 * adds a discount to the email sent when the pass ends, lib/renewal-offers.js.) Each scan is sent
 * to the ordinary signed /pass page with the rules of that moment. `album` is a catalogue number,
 * so renaming the album changes nothing; until the album is on the site, /?cat= opens the home page.
 * `page=g100` lands on the G100 page instead (Ian, 2026-12-03, for the Gallo G100 Festival: "we can
 * land on the G100 page which I will customise using the historic albums"); an album, if set, wins.
 */
import { cleanEventId, signPass } from './event-passes.js';

/** A catalogue number as it may appear in a link; '' when there is none. */
export const cleanCatalogue = (raw) => String(raw || '').replace(/[^\w .\/()+&-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);

/** The pages an event may land on (by name, so a link can't send people anywhere else). */
export const LANDING_PAGES = new Set(['g100']);
const cleanPage = (raw) => { const p = String(raw || '').trim().toLowerCase(); return LANDING_PAGES.has(p) ? p : ''; };

/** One event's settings as written (hours, until, limit, album, page, offer, offerdays), or null. */
export function eventRules(name, env = process.env.EVENT_LINKS) {
  const event = cleanEventId(name);
  if (!event) return null;
  for (const entry of String(env || '').split(/[;\n]/)) {
    const colon = entry.indexOf(':');
    if (colon < 0 || cleanEventId(entry.slice(0, colon)) !== event) continue;
    return Object.fromEntries(entry.slice(colon + 1).split(',').map((pair) => {
      const eq = pair.indexOf('=');
      return [pair.slice(0, eq < 0 ? undefined : eq).trim().toLowerCase(), eq < 0 ? '' : pair.slice(eq + 1).trim()];
    }));
  }
  return null;
}

/** The signed pass link of one event, or null when it isn't set up (or not readably). */
export function eventLink(name) {
  const rules = eventRules(name);
  if (!rules) return null;
  const event = cleanEventId(name);
  const signed = signPass({ e: event, h: rules.hours, u: rules.until, m: rules.limit || 0 });
  if (!signed.ok) { console.error(`[events] EVENT_LINKS entry for ${event} is not usable: ${signed.error}`); return null; }
  return { ...signed, album: cleanCatalogue(rules.album), page: cleanPage(rules.page) };
}

/** Where a scan of /e/<name> goes. Never an error: an event that isn't set up gets the poster page. */
export function eventLinkTarget(name) {
  const link = eventLink(name);
  if (!link) return `/go?src=event-${cleanEventId(name) || 'unknown'}`;
  const where = link.album ? `&c=${encodeURIComponent(link.album)}` : link.page ? `&pg=${link.page}` : '';
  return `/pass?${link.query}${where}`;
}
