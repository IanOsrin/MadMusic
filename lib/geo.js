// lib/geo.js — which country a visitor is in, for "Pay in Rand is for Africa" (Ian, 2026-12-01:
// "can we limit paystack to africa ips" → "Africa, build it"). Rand prices (Paystack) undercut the
// US-dollar ones (Stripe, $3.99), so outside Africa the rand option is withheld.
//
// Where the country comes from, best first:
//   1. CF-IPCountry — Cloudflare fronts the site and stamps the visitor's country on each request
//      (when its IP Geolocation setting is on). 'XX' (unknown) and 'T1' (Tor) don't count.
//   2. The address itself (CF-Connecting-IP, else req.ip) looked up in a country table built from
//      the Regional Internet Registries' allocations: @ip-location-db/geo-whois-asn-country,
//      CC BY 4.0 by the NRO (nro.net). Loaded once, compactly (a few MB), on first use.
// No answer → null, and callers treat "don't know" as "allowed": a failed lookup must never
// cost a sale. A VPN can make anyone look African; the firm control is Paystack's own setting
// for cards issued abroad.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import { createLogger } from './logger.js';

const log = createLogger('geo');
const require = createRequire(import.meta.url);

// Every African country and territory (ISO 3166-1 alpha-2).
export const AFRICA = new Set([
  'DZ', 'AO', 'BJ', 'BW', 'BF', 'BI', 'CV', 'CM', 'CF', 'TD', 'KM', 'CG', 'CD', 'CI', 'DJ', 'EG',
  'GQ', 'ER', 'SZ', 'ET', 'GA', 'GM', 'GH', 'GN', 'GW', 'KE', 'LS', 'LR', 'LY', 'MG', 'MW', 'ML',
  'MR', 'MU', 'MA', 'MZ', 'NA', 'NE', 'NG', 'RW', 'ST', 'SN', 'SC', 'SL', 'SO', 'ZA', 'SS', 'SD',
  'TZ', 'TG', 'TN', 'UG', 'ZM', 'ZW', 'RE', 'YT', 'SH', 'EH', 'IO',
]);

const unpack = (n) => String.fromCharCode(n >> 8, n & 0xff);

let v4 = null;   // { start: Uint32Array, end: Uint32Array, cc: Uint16Array }
let v6 = null;   // { start: BigUint64Array, end: BigUint64Array, cc: Uint16Array } — the top 64 bits
let loadFailed = false;

function dataFile(name) {
  return require.resolve(`@ip-location-db/geo-whois-asn-country/${name}`);
}

// Parsed straight from the file's bytes ("start,end,CC\n" per line, decimal numbers): splitting
// the 17 MB file into strings first briefly cost over 100 MB, too much on a 512 MB server.
function loadTable(name, wide) {
  const buf = readFileSync(dataFile(name));
  let n = 0;
  for (let k = 0; k < buf.length; k++) if (buf[k] === 10) n++;
  n += 1;
  const start = wide ? new BigUint64Array(n) : new Uint32Array(n);
  const end = wide ? new BigUint64Array(n) : new Uint32Array(n);
  const cc = new Uint16Array(n);
  let i = 0, p = 0;
  const num = () => {            // the decimal number at p, up to the next comma
    const s = p;
    while (p < buf.length && buf[p] !== 44) p++;
    const out = wide ? BigInt(buf.toString('latin1', s, p)) >> 64n : Number(buf.toString('latin1', s, p));
    p++;
    return out;
  };
  while (p < buf.length) {
    if (buf[p] === 10 || buf[p] === 13) { p++; continue; }
    const a = num();
    const b = num();
    const c1 = buf[p], c2 = buf[p + 1];
    while (p < buf.length && buf[p] !== 10) p++;
    if (c1 >= 65 && c1 <= 90 && c2 >= 65 && c2 <= 90) {
      start[i] = a; end[i] = b; cc[i] = (c1 << 8) | c2; i++;
    }
  }
  return { start: start.slice(0, i), end: end.slice(0, i), cc: cc.slice(0, i) };
}

function ensureLoaded() {
  if ((v4 && v6) || loadFailed) return !loadFailed;
  try {
    const t0 = Date.now();
    v4 = loadTable('geo-whois-asn-country-ipv4-num.csv', false);
    v6 = loadTable('geo-whois-asn-country-ipv6-num.csv', true);
    log.info(`country table loaded: ${v4.cc.length} IPv4 + ${v6.cc.length} IPv6 ranges in ${Date.now() - t0} ms`);
    return true;
  } catch (err) {
    loadFailed = true;
    log.error('country table could not be loaded — every visitor counts as "unknown" (allowed):', err?.message || err);
    return false;
  }
}

/** Load the table in the background a little after boot, so no payment waits for it. */
export function warmGeo(delayMs = 15000) {
  setTimeout(() => { ensureLoaded(); }, delayMs).unref?.();
}

function search(table, key) {
  let lo = 0, hi = table.start.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (key < table.start[mid]) hi = mid - 1;
    else if (key > table.end[mid]) lo = mid + 1;
    else return unpack(table.cc[mid]);
  }
  return null;
}

function v4ToNumber(ip) {
  const p = ip.split('.').map(Number);
  return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
}

function v6Top64(ip) {
  // Expand "::" and read the first four 16-bit groups.
  let [head, tail] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined ? (tail ? tail.split(':') : []) : [];
  if (t.length && t[t.length - 1].includes('.')) t.pop();   // an embedded IPv4 tail only touches the low bits
  const groups = tail !== undefined ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  let top = 0n;
  for (let i = 0; i < 4; i++) top = (top << 16n) | BigInt(parseInt(groups[i] || '0', 16) || 0);
  return top;
}

/** The country (ISO alpha-2) of an IP address, or null. */
export function countryOfIp(ip) {
  let addr = String(ip || '').trim();
  if (addr.startsWith('::ffff:') && isIP(addr.slice(7)) === 4) addr = addr.slice(7);
  const kind = isIP(addr);
  if (!kind || !ensureLoaded()) return null;
  return kind === 4 ? search(v4, v4ToNumber(addr)) : search(v6, v6Top64(addr));
}

/** The visitor's country, or null when it can't be told. */
export function visitorCountry(req) {
  const cf = String(req.headers?.['cf-ipcountry'] || '').trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(cf) && cf !== 'XX' && cf !== 'T1') return cf;
  const ip = String(req.headers?.['cf-connecting-ip'] || '').trim() || req.ip;
  return countryOfIp(ip);
}

/** true = in Africa, false = known to be elsewhere, null = don't know. */
export function visitorInAfrica(req) {
  const cc = visitorCountry(req);
  return cc ? AFRICA.has(cc) : null;
}
