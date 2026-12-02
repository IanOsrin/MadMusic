import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import http2 from 'node:http2';
import path from 'node:path';
import fs from 'node:fs/promises';
import compression from 'compression';
import cors from 'cors';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { fileURLToPath } from 'node:url';

// Import routes
import accessRouter from './routes/access.js';
import paymentsRouter from './routes/payments.js';
import contactRouter from './routes/contact.js';
import { isMixerOnly } from './lib/mixer-plans.js';
import playlistsRouter from './routes/playlists.js';
import catalogRouter from './routes/catalog.js';
import { findAlbumItems, findPublicPlaylist } from './routes/catalog/discovery.js';
import libraryRouter from './routes/library.js';
import accountRouter from './routes/account.js';
import streamRouter, { isContainerRedirectRequest } from './routes/stream.js';
import adminRouter, { requireAdminKey } from './routes/admin.js';
import editorialRouter from './routes/featured-editorial.js';
import artistBioRouter from './routes/artist-bio.js';
import downloadRouter from './routes/download.js';
import ringtoneRouter from './routes/ringtone.js';
import telkomRouter from './routes/telkom.js';
import podcastsRouter from './routes/podcasts.js';
import suggestionsRouter from './routes/suggestions.js';
import suggestedForYouRouter from './routes/suggested-for-you.js';
import previewRouter from './routes/preview.js';
import { cardsAdminRouter, passRouter, cardRouter } from './routes/cards.js';
import maddieRouter from './routes/maddie.js';
import mixerRouter from './routes/mixer.js';
import { createMixerInternalRouter } from './routes/mixer-internal.js';
import { createMixerHqAudioRouter } from './routes/mixer-hq-audio.js';
import { mixerSharedSecret, mixerPublicUrl } from './lib/mixer-bridge.js';
import { initSemanticIndex, semanticIndexStatus } from './lib/semantic-index.js';
import { initNameIndex, nameIndexStatus } from './lib/name-index.js';

import { validateAccessToken } from './lib/auth.js';
import { normalizeShareId } from './lib/format.js';
import { sanitizePlaylistForShare } from './lib/playlist.js';
import { buildShareUrl } from './lib/http.js';
import { tokenValidationCache } from './cache.js';
import { ensureToken, closeFmPool } from './fm-client.js';
import { isPgEnabled, closePgPool } from './lib/pg.js';
import { METADATA_SOURCE } from './lib/metadata-source.js';
import { loadAccessTokens } from './lib/token-store.js';
import { loadPlaylistByShareId } from './lib/playlist-store.js';
import { eventLinkTarget, cleanCatalogue } from './lib/event-links.js';
import { getTrackShareMeta, albumShareMetaFromItems, buildOgTags, inlineJson } from './lib/share-meta.js';
import { payChoice, dollarsWithheld } from './lib/stripe.js';
import { warmGeo } from './lib/geo.js';
import { bumpTaster, readTasterStats } from './lib/taster-stats.js';
import { resolveRequestOrigin } from './lib/http.js';
import { createPrecompressedStatic } from './lib/precompressed-static.js';
import { resolveClientIp, isCloudflareIp } from './lib/cloudflare-ips.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();

// ── Retired-instance kill switch ─────────────────────────────────────────────
// Set RETIRED_REDIRECT=https://musicafricadirect.com on a service to retire it:
// every request gets a 301 to the new home, with a small courtesy page for
// anything that renders HTML. Unset (the normal case), this is inert. Lets an
// old Render URL (madmusic.onrender.com) point people at the real site instead
// of dying with a platform error page.
if (process.env.RETIRED_REDIRECT) {
  const dest = process.env.RETIRED_REDIRECT.replace(/\/+$/, '');
  app.use((req, res) => {
    const target = dest + (req.originalUrl === '/' ? '' : req.originalUrl);
    res.status(301);
    res.setHeader('Location', target);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(`<!doctype html><html><head><meta charset="utf-8">
<title>We’ve moved</title>
<meta http-equiv="refresh" content="3;url=${target}">
<style>body{font-family:system-ui,sans-serif;background:#0d0b14;color:#f2eefc;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;text-align:center}
a{color:#b388ff} .card{padding:40px}</style></head>
<body><div class="card"><h1>Music Africa Direct has moved</h1>
<p>This address is no longer in use. You’ll be taken to the new home in a moment — or go straight to</p>
<p><a href="${target}">musicafricadirect.com</a></p></div></body></html>`);
  });
}

process.on('unhandledRejection', (err) => {
  console.error('unhandledRejection', err);
});
process.on('uncaughtException', (err) => {
  console.error('uncaughtException', err);
});

function parseTrustProxy(value) {
  const isProd = process.env.NODE_ENV === 'production';
  // Default: in production, trust exactly one proxy hop (Render's edge). In dev,
  // trust loopback only. Never default to trusting all hops.
  if (value === undefined || value === null) return isProd ? 1 : 'loopback';
  if (typeof value === 'number' || Array.isArray(value)) return value;
  if (typeof value === 'boolean') {
    // `true` makes req.ip the client-controlled left-most X-Forwarded-For, which
    // lets attackers rotate the header to defeat rate limiting. Refuse it in prod.
    if (value === true && isProd) {
      console.warn('[SECURITY] TRUST_PROXY=true is unsafe in production (spoofable client IP). Coercing to 1 hop.');
      return 1;
    }
    return value;
  }
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed) return isProd ? 1 : false;
  const lower = trimmed.toLowerCase();
  if (lower === 'true') {
    if (isProd) {
      console.warn('[SECURITY] TRUST_PROXY=true is unsafe in production (spoofable client IP). Set it to the proxy hop count (Render = 1). Coercing to 1.');
      return 1;
    }
    return true;
  }
  if (lower === 'false') return false;
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    return Number.isNaN(num) ? false : num;
  }
  if (trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

const trustProxySetting = parseTrustProxy(process.env.TRUST_PROXY);
app.set('trust proxy', trustProxySetting);

// Force HTTPS in production
if (process.env.NODE_ENV === 'production') {
  app.use((req, res, next) => {
    const proto = req.headers['x-forwarded-proto'] || req.protocol;
    if (proto !== 'https') {
      console.warn(`[SECURITY] Redirecting HTTP request to HTTPS: ${req.method} ${req.path}`);
      return res.redirect(301, `https://${req.get('host')}${req.url}`);
    }
    next();
  });

  app.use((req, res, next) => {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  });
}

// ── Umami analytics (self-hosted, ships dark) ────────────────────────────────
// Cookieless first-party visitor analytics. The tag only renders when BOTH
// env vars are set: UMAMI_URL (the Umami service origin, no trailing slash)
// and UMAMI_WEBSITE_ID (from Umami's dashboard after adding the website).
// Unset in dev/test → zero behavioural change.
const UMAMI_URL = (process.env.UMAMI_URL || '').trim().replace(/\/+$/, '');
const UMAMI_WEBSITE_ID = (process.env.UMAMI_WEBSITE_ID || '').trim();
const UMAMI_ENABLED = Boolean(UMAMI_URL && UMAMI_WEBSITE_ID);

// ── Google Analytics 4 (ships dark) ──────────────────────────────────────────
// Renders only when GA_MEASUREMENT_ID is set, so it can be switched off from
// the Render dashboard without a deploy. Runs ALONGSIDE Umami, which is
// cookieless — GA4 is not, and sets its own cookies. The id is validated
// against the G-XXXXXXX shape before being interpolated into a <script>: it
// comes from the environment, but the environment is not a place to take
// on faith when the value ends up in executable page markup.
const GA_MEASUREMENT_ID = (process.env.GA_MEASUREMENT_ID || '').trim();
const GA_ENABLED = /^G-[A-Z0-9]{4,20}$/i.test(GA_MEASUREMENT_ID);
if (GA_MEASUREMENT_ID && !GA_ENABLED) {
  console.warn(`[MASS] GA_MEASUREMENT_ID "${GA_MEASUREMENT_ID}" is not a valid G-XXXXXXXXXX id — Google Analytics NOT loaded.`);
}

// Security headers (applied to every response)
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      // inline scripts used in app.html; cdnjs for ringtone lamejs encoder; Umami tracker when configured
      `script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com https://www.googletagmanager.com${UMAMI_ENABLED ? ` ${UMAMI_URL}` : ''}`,
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",  // googleapis for Google Fonts CSS
      "img-src 'self' https: data: blob:",    // https: for S3 artwork URLs; blob: for canvas; data: for inline
      "media-src 'self' https: blob:",       // https: for direct S3 audio URLs; blob: for streamed audio
      `connect-src 'self' http://localhost:8765 http://127.0.0.1:8765 https://ipwho.is https://open.er-api.com https://www.googletagmanager.com https://www.google-analytics.com https://*.google-analytics.com https://*.analytics.google.com${UMAMI_ENABLED ? ` ${UMAMI_URL}` : ''}`,
      "font-src 'self' https:",              // https: for Google Fonts (fonts.gstatic.com)
      "frame-src 'self' https://www.googletagmanager.com",   // 'self' for the in-app ringtone modal iframe; GTM noscript iframe (ns.html)
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'"
    ].join('; ')
  );
  next();
});

// Mirrors routes/featured-editorial.js. Surfaced to the client (see loadHtml)
// so the hero can skip the guaranteed-empty /api/featured-editorial round-trip
// when the feature is off — saving one above-the-fold RTT on every page load.
const EDITORIAL_HERO_ENABLED = process.env.EDITORIAL_HERO_ENABLED === 'true';
// Mirrors routes/artist-bio.js — surfaced to the client so the artist view can
// skip the /api/artist-bio round-trip (which returns { found:false }) when off.
const ARTIST_BIO_ENABLED = process.env.ARTIST_BIO_ENABLED === 'true';
// ── Mad Mixer (its own home on Vercel since 2026-10-03, docs/mad-mixer-vercel-design.md) ──
// MAD hosts no Mixer page and no stem splitting. What MAD keeps:
//   MIXER_SHARED_SECRET (the same value on Vercel) mounts the signed internal API Mad Mixer calls:
//     /internal/mixer/* (routes/mixer-internal.js — entitlement by plan, MADMixer songs, free split
//     + its emails + confirm). Payments and codes stay in MAD.
//   MAD_MIXER_ENABLED=true + MIXER_URL (Mad Mixer's address) switch on the 🎚 buttons and the
//     left-menu item — plain links to MIXER_URL/?song=<id> — plus GET /api/mixer/mixable (which
//     tracks get a button), and send old /mixer links there. Otherwise all of that is 404.
const MAD_MIXER_ENABLED = process.env.MAD_MIXER_ENABLED === 'true';
const MIXER_SHARED_SECRET_SET = Boolean(mixerSharedSecret());
const MIXER_URL = mixerPublicUrl();
if (process.env.MIXER_URL && !MIXER_URL) console.warn('[MASS] MIXER_URL is not a usable https address — the Mad Mixer links stay off.');
const MIXER_LINKS = MAD_MIXER_ENABLED && Boolean(MIXER_URL);
// Where an old /mixer link goes: MIXER_URL/?song=ID (a MADMixer record id — not a secret). An old
// free-split email's /mixer?code=… moves into the fragment, so the code never reaches a server log.
function mixerAddress(query = {}) {
  const song = /^\d{1,12}$/.test(String(query.song || '')) ? String(query.song) : '';
  const code = String(query.code || '').trim().toUpperCase();
  return `${MIXER_URL}/${song ? `?song=${song}` : ''}${/^[A-Z0-9-]{4,64}$/.test(code) ? `#code=${encodeURIComponent(code)}` : ''}`;
}
app.use((req, res, next) => {
  const p = req.path.toLowerCase();
  if (p !== '/mixer' && p !== '/mad-mixer.html' && !p.startsWith('/api/mixer')) return next();
  if (!MIXER_LINKS) return res.status(404).send('Not found');
  if (p === '/mixer' || p === '/mad-mixer.html') return res.redirect(302, mixerAddress(req.query));
  next();
});

// ── Telkom feature flag ───────────────────────────────────────────────────────
// Telkom integration is OFF by default (ring-fenced June 2026 — waiting on
// Telkom for webhook secret/signature, IP ranges, and PartnerHUB confirmation).
// The code stays in place; this gate makes every /api/telkom/* endpoint return
// 404, and the webhook paths are NOT added to the auth skip-list while off.
// Known open issues to fix BEFORE enabling: fail-open when TELKOM_WEBHOOK_SECRET
// unset; raw '==' FM finds (telkom.js:75,247 → fmExactMatch); SUSPENDED/CANCELLED
// never disables tokens (disableSubscriptionToken type/key mismatch); billing
// renewal not mirrored to the JSON token store.
// To turn it back on, set TELKOM_ENABLED=true.
const TELKOM_ENABLED = process.env.TELKOM_ENABLED === 'true';

// Podcasts section (2026-06-11): ships dark. While the flag is off the path
// 404s BEFORE the auth middleware — otherwise an unmounted /api path falls
// through to the token wall and a stale frontend probing it would get a 403
// with requiresAccessToken, popping the token gate for no reason.
const PODCASTS_ENABLED = process.env.PODCASTS_ENABLED === 'true';

// "Similar albums" suggestions (2026-06-15): ships dark. Powered by the slim
// semantic album index (data/suggest.db, lib/semantic-index.js) — a local
// sqlite-vec nearest-neighbour query, never FileMaker. Like podcasts it 404s
// BEFORE the auth middleware while off so a stale frontend probing it never
// trips the token wall. Enable with SUGGESTIONS_ENABLED=true (an artifact must
// be present on disk or downloadable via SUGGEST_DB_URL — see initSemanticIndex).
const SUGGESTIONS_ENABLED = process.env.SUGGESTIONS_ENABLED === 'true';

// "Suggested for You" (2026-09-17): the first home rail, built from a
// subscriber's own listening once they have 100 different songs. Ships dark;
// needs the same semantic index as SUGGESTIONS_ENABLED. Subscriber-only (never
// skip-listed) and 404'd before auth while off.
const PERSONAL_RAIL_ENABLED = process.env.PERSONAL_RAIL_ENABLED === 'true';

// Guest preview mode (2026-07-05): ships dark. When on, visitors WITHOUT an
// access token can browse the app and play server-clipped ~30 s previews via
// the public /api/preview/:recordId route (routes/preview.js); the frontend
// shows a dismissible subscribe popup every 5 minutes instead of the blocking
// token gate. When off, everything behaves exactly as before (blocking gate,
// preview path 404s BEFORE the auth middleware — podcasts/suggestions pattern).
const GUEST_PREVIEW_ENABLED = process.env.GUEST_PREVIEW_ENABLED === 'true';
// Maddie — the record-shop assistant chat (prototype). Ships dark; needs
// ANTHROPIC_API_KEY at runtime (the route degrades to a clear 503 without it).
const MADDIE_ENABLED = process.env.MADDIE_ENABLED === 'true';
// CloudFront host for bucket media (e.g. d1abc234.cloudfront.net — host only,
// no scheme). When set, /api JSON responses and the client playback/artwork
// paths swap the S3 bucket host for this one, so songs and covers serve from
// edge locations instead of Stockholm ("songs hang" incident, 2026-07-27).
// Unset = exact previous behavior; unsetting it again is the instant rollback.
const MEDIA_CDN_HOST = (process.env.MEDIA_CDN_HOST || '').trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
const S3_MEDIA_HOST = 'mass-music-audio-files.s3.eu-north-1.amazonaws.com';

// ── Catalog metadata source (Postgres mirror migration) ───────────────────────
// Catalog READS come from either FileMaker (default) or the Postgres mirror of
// MadStreamer. FileMaker stays the system of record; this only switches the read
// path, and only when METADATA_SOURCE=postgres AND DATABASE_URL is set (the
// resolver in lib/metadata-source.js degrades to filemaker otherwise). Flip to
// postgres ONLY in the live env, after the mirror is populated. See
// docs/postgres-mirror.md.
console.log(`[MASS] Catalog metadata source: ${METADATA_SOURCE} (Postgres ${isPgEnabled() ? 'configured' : 'not configured'})`);

app.use((req, res, next) => {
  if (TELKOM_ENABLED) return next();
  if (req.path.toLowerCase().startsWith('/api/telkom')) {
    return res.status(404).send('Not found');
  }
  next();
});
app.use((req, res, next) => {
  if (PODCASTS_ENABLED) return next();
  if (req.path.toLowerCase().startsWith('/api/podcasts')) {
    return res.status(404).send('Not found');
  }
  next();
});
app.use((req, res, next) => {
  if (SUGGESTIONS_ENABLED) return next();
  if (req.path.toLowerCase().startsWith('/api/suggestions')) {
    return res.status(404).send('Not found');
  }
  next();
});
app.use((req, res, next) => {
  if (PERSONAL_RAIL_ENABLED) return next();
  if (req.path.toLowerCase().startsWith('/api/suggested-for-you')) {
    return res.status(404).send('Not found');
  }
  next();
});
app.use((req, res, next) => {
  if (GUEST_PREVIEW_ENABLED) return next();
  if (req.path.toLowerCase().startsWith('/api/preview')) {
    return res.status(404).send('Not found');
  }
  next();
});

// CORS configuration
const corsOrigins = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(',').map(o => o.trim()).filter(Boolean)
  : false;

app.use(cors({
  origin: corsOrigins,
  credentials: true,
  methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Access-Token', 'X-No-Compression']
}));

// Cloudflare refuses to cache any response whose Vary header names anything
// beyond Accept-Encoding (non-Enterprise plans) — and cors() above stamps
// "Vary: Origin" on EVERYTHING, which silently blocked all edge caching of
// /img/ assets (cf-cache-status: DYNAMIC, found 2026-07-28). Static images
// are origin-agnostic; strip the header so the cache-images rule can work.
app.use('/img', (_req, res, next) => { res.removeHeader('Vary'); next(); });

// Compression
app.use(compression({
  level: 6,
  threshold: 1024,
  filter: (req, res) => {
    if (req.headers['x-no-compression']) return false;
    return compression.filter(req, res);
  }
}));

// Response time logging
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const duration = Date.now() - start;
    if (req.path.startsWith('/api/') || duration > 100) {
      const cached = res.getHeader('X-Cache-Hit') === 'true' ? '[CACHED]' : '';
      console.log(`${req.method} ${req.path} ${res.statusCode} ${duration}ms ${cached}`);
    }
  });
  next();
});

// Capture raw body for Paystack webhook (must be before express.json)
app.use('/api/payments/webhook', express.raw({ type: 'application/json' }));
// Same for Stripe's webhook (its signature is over the exact bytes; routes/payments.js /stripe-webhook).
app.use('/api/payments/stripe-webhook', express.raw({ type: 'application/json' }));
// Mad Mixer's internal calls are signed over the exact bytes sent — capture them raw before
// express.json can parse them (any content type: the signature, not the header, decides).
if (MIXER_SHARED_SECRET_SET) app.use('/internal/mixer', express.raw({ type: () => true, limit: '16kb' }));

// JSON body limit kept tight to protect 512 MB Render workers from a single
// oversized payload blowing the heap. Large uploads (XLSX ingest, audio, ZIPs)
// go through multer / express.raw on their specific routes.
app.use(express.json({ limit: '2mb' }));


// Rate limiting configuration
const isDevelopment = (process.env.NODE_ENV === 'development' || process.env.HOST === 'localhost' || process.env.HOST === '127.0.0.1');

// In test mode (MASS_NO_LISTEN=true) rate limits would prevent supertest from
// firing many requests against the same endpoint. Skip in that case only.
const TEST_MODE = process.env.MASS_NO_LISTEN === 'true';
const skipInTest = () => TEST_MODE;

// Cloudflare has fronted the site since 2026-07-27, so the connecting peer —
// and therefore req.ip under trust proxy=1 — is a Cloudflare edge address
// that's the SAME for every visitor routed through it. Keyed that way, ALL
// users shared one per-IP budget and the site 429'd for everyone under normal
// load ("clicking does nothing", 2026-07-31). Key by the real client instead:
// CF-Connecting-IP is stamped by Cloudflare itself and can't be forged through
// it; direct-to-origin traffic (no CF) falls back to req.ip as before.
// ipKeyGenerator normalizes IPv6 to its /56 so one visitor can't rotate
// addresses within their allocation to dodge the limit.
// ...but ONLY when the request demonstrably arrived through Cloudflare. An
// origin is not always reached through its CDN, and any client on the other
// route can set CF-Connecting-IP freely — rotating it for an unlimited budget,
// or aiming it at a victim to burn theirs. Under trust proxy=1 req.ip is the
// peer the platform observed (Cloudflare in normal operation), and it appends
// to X-Forwarded-For rather than replacing it, so that position is not
// client-controllable. Verify it, then trust the header.
//
// 2026-07-31, SECOND incident: verifying the peer against Cloudflare's ranges
// (below) did NOT work on this topology — req.ip is evidently not the CF edge
// address, so isCloudflareIp() returned false for real traffic, the header was
// ignored, and visitors collapsed into per-edge shared buckets. Symptom: album
// clicks 429'd on /api/search and fell through to the home page. Reverted to
// the working behaviour until we know what req.ip actually is in production —
// logClientIpShape() below samples it. Re-enabling the check without that data
// will break the site again.
const VERIFY_CF_PEER = process.env.VERIFY_CF_PEER === 'true';

const clientIpKey = (req) => {
  if (VERIFY_CF_PEER) return ipKeyGenerator(resolveClientIp(req) || '');
  logClientIpShape(req);
  return ipKeyGenerator(req.headers['cf-connecting-ip'] || req.ip || '');
};

// Diagnostic: log the address shape once a minute so we can see what the proxy
// chain actually delivers, without spamming logs or exposing per-request data.
let _ipShapeLoggedAt = 0;
function logClientIpShape(req) {
  const now = Date.now();
  if (now - _ipShapeLoggedAt < 60_000) return;
  _ipShapeLoggedAt = now;
  const xff = String(req.headers['x-forwarded-for'] || '');
  console.log('[ip-shape]', JSON.stringify({
    reqIp: req.ip,
    reqIpIsCloudflare: isCloudflareIp(req.ip),
    xffCount: xff ? xff.split(',').length : 0,
    xffRightmost: xff ? xff.split(',').pop().trim() : null,
    xffRightmostIsCloudflare: xff ? isCloudflareIp(xff.split(',').pop().trim()) : null,
    socket: req.socket?.remoteAddress,
    hasCfConnectingIp: !!req.headers['cf-connecting-ip'],
    hasCfRay: !!req.headers['cf-ray'],
    trustProxy: app.get('trust proxy')
  }));
}

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  // 100/15min was also simply too small for this app — a single G100 page
  // view fires ~20 API calls. 600 ≈ 40/min sustained per real visitor.
  max: isDevelopment ? 1000 : 600,
  message: { error: 'Too many requests, please try again later' },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: clientIpKey,
  // Cover images are 302s to S3 (see isContainerRedirectRequest) — free to
  // serve, and there are ~100 per results page, so they must not spend the
  // budget that real searches need.
  skip: (req) => skipInTest() || isContainerRedirectRequest(req.baseUrl + req.path, req.query)
});

const expensiveLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: isDevelopment ? 500 : 40,
  message: { error: 'Rate limit exceeded for this endpoint' },
  keyGenerator: clientIpKey,
  skip: skipInTest
});

const paymentLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { error: 'Too many payment requests, please try again later' },
  keyGenerator: clientIpKey,
  skip: skipInTest
});

// Free-trial minting is the cheapest thing to abuse on the site — a legit
// visitor needs exactly one attempt (maybe two for a typo), so 5/hour/IP.
const trialLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  message: { error: 'Too many trial requests, please try again later' },
  keyGenerator: clientIpKey,
  skip: skipInTest
});

// "Contact us" is public (people who can't sign in need it most) — keep it from being a spam cannon.
const contactLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  message: { ok: false, error: 'Too many messages — please try again later, or email serverdev@musicafricadirect.com.' },
  keyGenerator: clientIpKey,
  skip: skipInTest
});

// Mad Mixer on Vercel → MAD (signed; outside /api/, so no token middleware and no apiLimiter —
// the router has its own limits). Mounted only when MIXER_SHARED_SECRET is set.
if (MIXER_SHARED_SECRET_SET) {
  app.use('/internal/mixer', createMixerInternalRouter({ resolveToken: resolveTokenForMixer }));
  console.log('[MASS] Mad Mixer internal API on /internal/mixer');
  // HQ stems: the Mixer's signed links stream each stem from Vision (routes/mixer-hq-audio.js)
  app.use('/mixer-hq', createMixerHqAudioRouter());
}

// Apply general rate limiting to all API routes
app.use('/api/', apiLimiter);

// Apply stricter rate limits to expensive and payment-sensitive endpoints
app.use(['/api/explore', '/api/trending', '/api/featured-albums', '/api/missing-audio-songs', '/api/singles'], expensiveLimiter);
app.use(['/api/payments/initialize', '/api/payments/subscribe', '/api/payments/offer', '/api/ringtone/initiate'], paymentLimiter);
app.use('/api/payments/trial', trialLimiter);
// Event-pass claims (routes/cards.js): a crowd at one venue often shares one IP (venue Wi-Fi,
// mobile-network NAT), so this is looser than the trial limiter — the event's own use limit and
// end date are the real cap.
// Starting a voucher card (/card): a card code is the secret, so keep guessing slow.
app.use('/api/card/redeem', rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 20,
  message: { ok: false, error: 'Too many tries from this connection — please wait a few minutes.' },
  keyGenerator: clientIpKey,
  skip: skipInTest
}));
app.use('/api/pass/claim', rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 60,
  message: { ok: false, error: 'Too many passes from this connection — please try again in a few minutes.' },
  keyGenerator: clientIpKey,
  skip: skipInTest
}));
app.use('/api/contact', contactLimiter);

// Add Cache-Control headers
app.use((req, res, next) => {
  if (req.path.startsWith('/api/')) {
    if (process.env.NODE_ENV === 'development') {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    } else {
      res.setHeader('Cache-Control', 'private, no-store');
    }
  } else if (req.path === '/' || req.path.endsWith('.html')) {
    // HTML must never be cached — in any environment — so deploys take effect immediately
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
  next();
});

// Token validation cache and middleware
// 20 min, raised from 5 (2026-07-31). At 5 min every active token forced a
// FileMaker _find twelve times an hour — ~33 finds/sec at 10k subscribers,
// against a queue that manages 10-40 ops/sec in total and is shared with
// playback resolution and payments. Token churn alone could starve the app.
//
// The trade-off, stated plainly: a token cached as VALID is served from cache
// without re-checking FileMaker until it expires, so revoking access now takes
// effect within 20 minutes rather than 5. That only affects tokens already
// judged valid — a definitive denial still deletes the entry on the spot, and
// the 24h stale-grace path is unchanged. For a music subscription, up to 20
// extra minutes for a lapsed account is a fair price for 4x less FM load; if a
// revocation ever needs to be immediate, POST the admin cache flush.
//
// Tunable per environment via TOKEN_CACHE_TTL_MS.
const TOKEN_CACHE_TTL_MS = Number.parseInt(process.env.TOKEN_CACHE_TTL_MS || '', 10) || 20 * 60 * 1000;

// Concurrent-validation dedup. On a cold start the per-process tokenValidationCache
// is empty, and the SPA fires a burst of /api/* calls at once. Without this map,
// every request in that burst with the SAME token would miss the cache
// simultaneously and each fire its own FileMaker _find (+ usage PATCH), flooding
// the FM request queue (cap 8) while FM Cloud is itself cold — the root cause of
// multi-minute "won't play" stalls. This collapses a burst of identical-token
// lookups into a single in-flight FM round-trip (the swr-cache.js dedup principle,
// applied to the auth read path per CLAUDE.md's hard rule).
const tokenValidationInFlight = new Map(); // cacheKey -> Promise<validation>

function validateAccessTokenDeduped(accessToken, cacheKey) {
  const existing = tokenValidationInFlight.get(cacheKey);
  if (existing) return existing;
  const p = validateAccessToken(accessToken)
    .finally(() => tokenValidationInFlight.delete(cacheKey));
  tokenValidationInFlight.set(cacheKey, p);
  return p;
}

// Mad Mixer's view of a code (POST /internal/mixer/entitlement). The same cache, dedup and 24 h
// stale grace as the /api token middleware below — which it deliberately does not touch — plus
// where the answer came from: 'cache' | 'fm' | 'stale' | 'json'. Entries it writes have the
// middleware's shape, so a listener's next /api call reuses them (and vice versa). A cached entry
// with no FileMaker recordId came from the JSON fallback, and is reported as 'json'.
const TOKEN_STALE_GRACE_MS = 24 * 60 * 60 * 1000;
async function resolveTokenForMixer(code) {
  const cacheKey = String(code || '').trim().toUpperCase();
  const cached = tokenValidationCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return { valid: true, source: cached.data?.recordId ? 'cache' : 'json', data: cached.data };
  }
  const validation = await validateAccessTokenDeduped(cacheKey, cacheKey);
  if (!validation.valid) {
    if (validation.definitive !== true && cached?.data && (Date.now() - cached.expiresAt) < TOKEN_STALE_GRACE_MS) {
      return { valid: true, source: 'stale', data: cached.data };
    }
    if (validation.definitive === true) tokenValidationCache.delete(cacheKey);
    return { valid: false, definitive: validation.definitive === true, reason: validation.reason, source: validation.source || 'fm' };
  }
  const data = {
    code:            cacheKey,
    type:            validation.type,
    expirationDate:  validation.expirationDate,
    email:           validation.email || null,
    recordId:        validation.recordId || null
  };
  tokenValidationCache.set(cacheKey, { data, expiresAt: Date.now() + TOKEN_CACHE_TTL_MS });
  return { valid: true, source: validation.source || 'fm', data };
}

// ── Media CDN rewrite (MEDIA_CDN_HOST) ────────────────────────────────────────
// One choke point for every media URL the client ever sees: swap the S3 bucket
// host for the CloudFront host in /api JSON responses. FM data keeps canonical
// S3 URLs (system of record untouched); only the wire format changes. Server-
// side consumers (mp3-preview, streamer sync, resize cron) read the FM values
// directly and never pass through here.
if (MEDIA_CDN_HOST) {
  const S3_HOST_RE = new RegExp(`https://${S3_MEDIA_HOST.replace(/\./g, '\\.')}/`, 'g');
  const CDN_PREFIX = `https://${MEDIA_CDN_HOST}/`;
  app.use('/api/', (req, res, next) => {
    const origJson = res.json.bind(res);
    res.json = (body) => {
      try {
        const s = JSON.stringify(body);
        if (s && s.includes(S3_MEDIA_HOST)) {
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          return res.send(s.replace(S3_HOST_RE, CDN_PREFIX));
        }
      } catch { /* circular/BigInt surprise → fall through to plain json */ }
      return origJson(body);
    };
    next();
  });
}

app.use('/api/', async (req, res, next) => {
  const skipPaths = [
    '/access/validate', '/wake', '/container', '/random-songs', '/public-playlists',
    '/search', '/album', '/trending', '/explore', '/featured-albums', '/missing-audio-songs',
    '/g100-albums', '/g100-playlists', '/genres', '/singles', '/featured-editorial', '/artist-bio',
    // Public catalogue content (same class as /trending): the hero rail reads
    // it on every page load, including guest-mode visits with no token.
    '/new-releases',
    // Global Favourites rail (aggregate library-save counts, no user data) —
    // shown to guests since 2026-07-17 (lives on the G100 page).
    '/global-favorites',
    '/auth', '/payments/initialize', '/payments/subscribe', '/payments/offer', '/payments/trial', '/payments/callback',
    '/payments/webhook', '/payments/stripe-webhook', '/payments/plans', '/payments/subscription-plan',
    '/contact',   // "Contact us" — must work for people who can't sign in (rate-limited above)
    '/access/stream-events', '/access/logout', '/access/email/', '/health',
    '/tokens/resync', '/tokens/unsynced', '/tokens/clear-trials', '/pg-mirror',
    // Telkom webhook paths skip token auth ONLY while the integration is live;
    // ring-fenced (404 before this middleware) when TELKOM_ENABLED is off.
    ...(TELKOM_ENABLED ? ['/telkom/subscription', '/telkom/billing'] : []),
    // Podcasts are public catalogue content (like /trending, /singles); the
    // path is only mounted when PODCASTS_ENABLED, so skip it under the same gate.
    ...(PODCASTS_ENABLED ? ['/podcasts'] : []),
    // Similar-albums suggestions are public catalogue content; only skip-listed
    // while enabled (the path is 404'd before this middleware when off).
    ...(SUGGESTIONS_ENABLED ? ['/suggestions'] : []),
    // Guest previews are server-clipped ~30 s streams — public BY DESIGN, and
    // only while the feature is on (404'd before this middleware when off).
    ...(GUEST_PREVIEW_ENABLED ? ['/preview/'] : []),
    // Maddie, the record-shop assistant, is SUBSCRIBER-ONLY (2026-07-17):
    // every /api/maddie/* call must carry a valid access token — each LLM
    // message costs real money, so guests don't get her. (Path is 404'd
    // before this middleware when the flag is off.)
    '/download/',
    '/ringtone/',
    // Taster play beacon — guests BY DESIGN (aggregate counter, no user data).
    // The report skips token auth like the other admin endpoints above
    // (/pg-mirror, /tokens/*) because requireAdminKey guards it instead.
    '/taster/event',
    '/taster/report',
    // Voucher cards + event passes (routes/cards.js): /cards/* is guarded by requireAdminKey
    // instead; /pass/claim is public BY DESIGN (an event QR's page, before any code exists).
    '/cards/',
    '/pass/claim',
    '/card/redeem',   // public: a voucher card's page, before the code works
    '/catalog/',
    // An old free-split email's Confirm link (sent before Mad Mixer moved) — it carries no access
    // token; it is forwarded to MIXER_URL below.
    ...(MIXER_LINKS ? ['/mixer/trial/confirm'] : [])
  ];

  // Mad Mixer-only codes (free split / Mixer plan) open Mad Mixer on its own home and nothing in
  // MAD — above all, never full streaming. Checked on every path that lets a token through below.
  const mixerOnlyRefused = (data) => {
    if (!data || !isMixerOnly(data.type)) return false;
    res.status(403).json({ ok: false, error: 'This Mad Mixer code does not include MAD streaming.', mixerOnly: true, requiresAccessToken: true });
    return true;
  };

  if (skipPaths.some(path => req.path === path || req.path.startsWith(path))) {
    return next();
  }

  const accessToken = req.headers['x-access-token'] || req.body?.accessToken;

  if (!accessToken) {
    return res.status(403).json({
      ok: false,
      error: 'Access token required',
      requiresAccessToken: true
    });
  }

  const cacheKey = accessToken.trim().toUpperCase();
  const cached = tokenValidationCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    if (mixerOnlyRefused(cached.data)) return;
    req.accessToken = cached.data;
    return next();
  }

  const validation = await validateAccessTokenDeduped(accessToken, cacheKey);

  if (!validation.valid) {
    const STALE_GRACE_MS = 24 * 60 * 60 * 1000;
    // Only fall back to the stale cache when FileMaker was UNREACHABLE (network/
    // 5xx/timeout). An authoritative "token disabled / expired / in use elsewhere"
    // verdict must deny immediately — otherwise a revoked subscriber keeps access
    // for up to 24h. validateAccessToken sets `definitive: true` for real denials.
    const fmUnavailable = validation.definitive !== true;
    if (fmUnavailable && cached?.data && (Date.now() - cached.expiresAt) < STALE_GRACE_MS) {
      console.warn(`[MASS] FM unreachable (${validation.reason}), using stale cache for token ${cacheKey.slice(0, 8)}…`);
      if (mixerOnlyRefused(cached.data)) return;
      req.accessToken = cached.data;
      return next();
    }
    // Definitive denial: drop any cached entry so it can't be reused.
    if (validation.definitive === true) tokenValidationCache.delete(cacheKey);
    return res.status(403).json({
      ok: false,
      error: 'Invalid or expired access token',
      reason: validation.reason,
      // true = FileMaker gave a real verdict (expired / disabled / no such code), not an outage —
      // the phone app only tells the listener their saved code is bad when this is set.
      definitive: validation.definitive === true,
      requiresAccessToken: true
    });
  }

  const tokenData = {
    code:            accessToken,
    type:            validation.type,
    expirationDate:  validation.expirationDate,
    email:           validation.email || null,
    recordId:        validation.recordId || null
  };

  tokenValidationCache.set(cacheKey, { data: tokenData, expiresAt: Date.now() + TOKEN_CACHE_TTL_MS });

  if (mixerOnlyRefused(tokenData)) return;
  req.accessToken = tokenData;
  next();
});

// Serve static files EARLY
const PUBLIC_DIR = path.join(__dirname, 'public');
const REGEX_STATIC_FILES = /\.(jpe?g|png|gif|svg|webp|ico|woff2?|ttf|eot|mp3|mp4|webm)$/i;

// ── Deploy-time cache buster ────────────────────────────────────────────────
// A unique stamp generated once per server start.  Render restarts on every
// deploy, so this automatically invalidates all browser-cached JS/CSS without
// any manual version-bumping.
const DEPLOY_STAMP = Date.now().toString(36); // e.g. "lzxabcd"

/**
 * Read an HTML file from disk and replace every `?v=<anything>` query string
 * on JS/CSS asset references with `?v=<DEPLOY_STAMP>`.
 * Matches any root-relative path ending in .js/.css — not just /js/ and /css/,
 * because the desktop bundle lives at the root (/app.min.js). While it was
 * excluded it was the one asset nothing could bust: the ?v= was hand-written
 * in app.html and cacheControlFor() serves anything with ".min." as immutable
 * for a year, so shipped desktop changes never reached returning visitors
 * (real bug, 2026-09-07, picker change). Keying on the extension also keeps
 * non-code assets out — /img/g100-banner.png?v=2 must stay as authored.
 * `[^"&]*` stops at the first `&` so extra params survive (?v=112&t=...).
 * In production the result is cached in memory (one read per boot).
 * In development the file is read fresh on every request so edits are
 * visible immediately without restarting the server.
 */
const _htmlCache = new Map();
const DEV_MODE = process.env.NODE_ENV !== 'production';
async function loadHtml(filename) {
  if (!DEV_MODE && _htmlCache.has(filename)) return _htmlCache.get(filename);
  const raw = await fs.readFile(path.join(PUBLIC_DIR, filename), 'utf8');
  let stamped = raw.replace(
    /((?:src|href)="\/[^"?]*\.(?:js|css))\?v=[^"&]*/g,
    `$1?v=${DEPLOY_STAMP}`
  );
  // Feature flags for the client. Injected into <head> (not appended at the
  // end of the document) so they exist BEFORE any classic <script> executes —
  // auth.js boots synchronously and reads __GUEST_PREVIEW to decide between
  // the blocking token gate and guest mode. The individual flags:
  //   __EDITORIAL_HERO — hero skips the guaranteed-empty /api/featured-editorial
  //     round-trip when off and goes straight to /api/new-releases.
  //   __SUGGESTIONS — album page skips the /api/suggestions round-trip (404 when off).
  //   __ARTIST_BIO — artist view skips the /api/artist-bio round-trip when off.
  //   __GUEST_PREVIEW — visitors without a token get browse + 30 s previews + a
  //     dismissible subscribe popup instead of the blocking gate (auth.js/mobile main.js).
  const flagScript = '<script>'
    + `window.__EDITORIAL_HERO=${EDITORIAL_HERO_ENABLED ? 'true' : 'false'};`
    + `window.__SUGGESTIONS=${SUGGESTIONS_ENABLED ? 'true' : 'false'};`
    + `window.__PERSONAL_RAIL=${PERSONAL_RAIL_ENABLED ? 'true' : 'false'};`
    + `window.__ARTIST_BIO=${ARTIST_BIO_ENABLED ? 'true' : 'false'};`
    + `window.__GUEST_PREVIEW=${GUEST_PREVIEW_ENABLED ? 'true' : 'false'};`
    + `window.__MADDIE=${MADDIE_ENABLED ? 'true' : 'false'};`
    //   __PAY_CHOICE — PAYMENT_GATEWAY=choice: { stripeMinCents } and the pay screens show
    //     "Pay in Rand" (Paystack) beside "Pay in Your Choice of Currency" (Stripe); false = one button.
    + `window.__PAY_CHOICE=${payChoice() ? inlineJson(payChoice()) : 'false'};`
    //   __MAD_MIXER / __MAD_MIXER_URL — the 🎚 buttons and the left-menu item, plain links to
    //     Mad Mixer's own home (MAD_MIXER_ENABLED + MIXER_URL; js/mad-mixer-links.js).
    + `window.__MAD_MIXER=${MIXER_LINKS ? 'true' : 'false'};`
    + `window.__MAD_MIXER_URL=${MIXER_LINKS ? inlineJson(MIXER_URL) : 'false'};`
    //   __MEDIA_CDN — CloudFront host for bucket media (false = serve S3 direct).
    //   The client treats this host as direct-playable (no container proxy) and
    //   playTrack/artwork paths rewrite S3 URLs onto it. Set MEDIA_CDN_HOST on
    //   Render once the distribution is live; unset to roll back instantly.
    + `window.__MEDIA_CDN=${MEDIA_CDN_HOST ? `'${MEDIA_CDN_HOST}'` : 'false'};`
    + '</script>'
    // Umami visitor analytics (cookieless; deferred so it never blocks boot).
    + (UMAMI_ENABLED
        ? `\n<script defer src="${UMAMI_URL}/script.js" data-website-id="${UMAMI_WEBSITE_ID.replace(/"/g, '')}"></script>`
        : '')
    // Google Analytics 4 — CONSENT-GATED. This does NOT load the tag; it only
    // defines the loader. Nothing contacts Google and no GA cookie is set until
    // the page calls window.__loadGA(), which the cookie banner does on an
    // explicit Accept. Umami keeps running either way — it is cookieless, which
    // is exactly why it never needed a gate.
    + (GA_ENABLED
        ? `\n<script>window.__GA_ID='${GA_MEASUREMENT_ID}';`
        + `window.__loadGA=function(){if(window.__gaLoaded)return;window.__gaLoaded=1;`
        + `var s=document.createElement('script');s.async=1;`
        + `s.src='https://www.googletagmanager.com/gtag/js?id='+window.__GA_ID;`
        + `document.head.appendChild(s);`
        + `window.dataLayer=window.dataLayer||[];window.gtag=function(){window.dataLayer.push(arguments);};`
        + `window.gtag('js',new Date());window.gtag('config',window.__GA_ID);};</script>`
        : '');
  stamped = /<head[^>]*>/i.test(stamped)
    ? stamped.replace(/<head[^>]*>/i, (m) => `${m}\n${flagScript}`)
    : `${flagScript}\n${stamped}`;
  if (!DEV_MODE) _htmlCache.set(filename, stamped);
  return stamped;
}

/** Africa pays in rand only: its visitors' page says there is no choice, so it draws the one rand button. */
function payFlagFor(req, html) {
  return dollarsWithheld(req) ? html.replace(/window\.__PAY_CHOICE=\{.*?\}\};/, 'window.__PAY_CHOICE=false;') : html;
}

function sendHtml(res, filename) {
  return loadHtml(filename)
    .then(html => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      // HTML documents carry inline app logic, so they must never be cached —
      // by browsers OR shared proxies. The path-based middleware above only
      // matches '/' and '*.html', so extensionless view routes like /mobile,
      // /albums, /jukebox would otherwise be served with no Cache-Control and
      // get heuristically cached, leaving stale inline JS on devices.
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.send(payFlagFor(res.req, html));
    })
    .catch(err => {
      console.error(`[MASS] sendHtml failed for ${filename}:`, err.message);
      if (!res.headersSent) res.status(500).send('Server error loading page');
    });
}
// ───────────────────────────────────────────────────────────────────────────

// Single source of truth for static-asset Cache-Control, shared by the
// precompressed layer below and express.static so the two never disagree.
function cacheControlFor(filePath) {
  if (filePath.includes('.min.') || /\.[a-f0-9]{8,}\./i.test(filePath)) {
    return 'public, max-age=31536000, immutable';
  } else if (REGEX_STATIC_FILES.test(filePath)) {
    return 'public, max-age=604800';
  } else if (filePath.endsWith('.js') || filePath.endsWith('.css')) {
    // In dev: no caching so edits show immediately.
    // In production: 1 hour with revalidation (deploy stamp handles busting).
    return DEV_MODE ? 'no-store' : 'public, max-age=3600, must-revalidate';
  }
  return 'no-cache';
}

// ── Sitemap (registered BEFORE the static layer so it always wins) ────────────
// Flag off → the static three-URL map. Flag on → a generated index over the
// whole catalogue (artists/albums/genres from the slug index, PG mirror).
const CATALOG_PAGES_ENABLED = process.env.CATALOG_PAGES_ENABLED === 'true';
app.get('/sitemap.xml', async (_req, res) => {
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=86400');
  const urlTag = (loc, priority = '0.6') => `<url><loc>${loc}</loc><priority>${priority}</priority></url>`;
  const staticUrls = [
    urlTag('https://musicafricadirect.com/', '1.0'),
    urlTag('https://musicafricadirect.com/mobile', '0.8'),
    urlTag('https://musicafricadirect.com/access', '0.5'),
  ];
  let urls = staticUrls;
  if (CATALOG_PAGES_ENABLED) {
    try {
      const { getIndex } = await import('./lib/catalog-slugs.js');
      const idx = await getIndex();
      urls = [
        ...staticUrls,
        urlTag('https://musicafricadirect.com/browse', '0.9'),
        ...[...idx.genres.keys()].map((s) => urlTag(`https://musicafricadirect.com/genre/${s}`, '0.8')),
        ...[...idx.artists.keys()].map((s) => urlTag(`https://musicafricadirect.com/artist/${s}`, '0.7')),
        ...[...idx.albums.keys()].map((s) => urlTag(`https://musicafricadirect.com/album/${s}`)),
      ];
    } catch (err) {
      console.warn('[sitemap] catalogue index unavailable, serving static map:', err?.message || err);
    }
  }
  res.send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>`);
});

// Serve boot-time brotli-q11 / gzip-9 copies of static text assets ahead of
// express.static. Production only: in dev we want fresh disk reads on every
// edit, so this layer is skipped and express.static (with on-the-fly q4) serves.
if (!DEV_MODE) {
  const precompressed = createPrecompressedStatic(PUBLIC_DIR, cacheControlFor);
  const { count, rawBytes, brBytes } = precompressed.stats;
  console.log(`[MASS] Precompressed ${count} static assets (br q11): ${(rawBytes / 1024).toFixed(0)}KB -> ${(brBytes / 1024).toFixed(0)}KB`);
  app.use(precompressed);
}

app.use(express.static(PUBLIC_DIR, {
  index: false,
  setHeaders: (res, filePath) => {
    res.setHeader('Cache-Control', cacheControlFor(filePath));
  },
  etag: true,
  lastModified: true
}));

// Jukebox image endpoint
app.get('/img/jukebox.webp', async (req, res, next) => {
  try {
    const JUKEBOX_IMAGE_PATH = path.join(PUBLIC_DIR, 'img', 'jukebox.png');
    await fs.access(JUKEBOX_IMAGE_PATH);
    res.type('image/png');
    res.sendFile(JUKEBOX_IMAGE_PATH);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENAMETOOLONG')) return next();
    next(err);
  }
});

// ========= ROUTE MOUNTS =========
app.use('/api/access', accessRouter);
app.use('/api/payments', paymentsRouter);
app.use('/api/contact', contactRouter);
app.use('/api/cards', cardsAdminRouter);  // voucher cards + event links — admin key only
app.use('/api/pass', passRouter);          // public: claim an event pass
app.use('/api/card', cardRouter);          // public: start a voucher card with an email
if (TELKOM_ENABLED) app.use('/api/telkom', telkomRouter); // ring-fenced: 404'd above when off
if (PODCASTS_ENABLED) app.use('/api', podcastsRouter);    // dark until PODCASTS_ENABLED=true
if (SUGGESTIONS_ENABLED) app.use('/api', suggestionsRouter); // dark until SUGGESTIONS_ENABLED=true
if (PERSONAL_RAIL_ENABLED) app.use('/api', suggestedForYouRouter); // dark until PERSONAL_RAIL_ENABLED=true
if (GUEST_PREVIEW_ENABLED) app.use('/api', previewRouter);   // dark until GUEST_PREVIEW_ENABLED=true
if (MIXER_LINKS) {
  // Mad Mixer lives at MIXER_URL: only the 🎚 button map stays here. A Confirm link from an email
  // sent before the move is forwarded to the Mixer (code + sig in the fragment).
  app.use('/api/mixer', (req, res, next) => {
    if (req.path === '/mixable') return next();
    if (req.method === 'GET' && req.path === '/trial/confirm') {
      const t = String(req.query.t || ''), sig = String(req.query.s || '');
      if (/^[A-Za-z0-9-]{4,64}$/.test(t) && /^[\w-]{8,64}$/.test(sig)) {
        return res.redirect(302, `${MIXER_URL}/#confirm=${encodeURIComponent(t.toUpperCase())}.${sig}`);
      }
    }
    res.status(404).json({ ok: false, error: 'Mad Mixer has moved.', movedTo: MIXER_URL });
  });
  app.use('/api/mixer', mixerRouter);                         // GET /mixable only
}
if (MADDIE_ENABLED) app.use('/api/maddie', maddieRouter);     // dark until MADDIE_ENABLED=true
if (CATALOG_PAGES_ENABLED) {                                  // dark until CATALOG_PAGES_ENABLED=true
  // Public server-rendered catalogue pages (SEO tier 2): /browse, /artist/:slug,
  // /album/:slug, /genre/:slug. Marketing surfaces outside the app — previews only.
  const { default: catalogPagesRouter } = await import('./routes/catalog-pages.js');
  app.use(catalogPagesRouter);
  // Warm the slug index at boot — the cold build is a ~30s PG aggregation and
  // must never land on a visitor's (or Googlebot's) first request.
  import('./lib/catalog-slugs.js')
    .then((m) => m.getIndex())
    .catch((e) => console.warn('[catalog-pages] index warm-up failed (will retry on demand):', e?.message || e));
}
app.use('/api/download', downloadRouter);
app.use('/api/ringtone', ringtoneRouter);
app.use('/api/playlists', playlistsRouter);
app.use('/api/library', libraryRouter);
// Account self-service (Apple Guideline 5.1.1(v) requires in-app deletion).
// Deliberately NOT in the auth skip-list above: you may only delete the account
// whose valid access token you are holding.
app.use('/api/account', accountRouter);
app.use('/api', catalogRouter);
app.use('/api', streamRouter);
app.use('/api', adminRouter);
app.use('/api', editorialRouter);
app.use('/api', artistBioRouter);

// Shared playlist routes (not under /api/playlists)
app.get('/api/shared-playlists/:shareId', async (req, res) => {
  try {
    const shareId = normalizeShareId(req.params?.shareId);
    if (!shareId) {
      res.status(400).json({ ok: false, error: 'Share ID required' });
      return;
    }

    const playlist = await loadPlaylistByShareId(shareId);
    if (!playlist) {
      res.status(404).json({ ok: false, error: 'Playlist not found' });
      return;
    }

    const payload = sanitizePlaylistForShare(playlist);
    const shareUrl = buildShareUrl(req, shareId);

    res.json({ ok: true, playlist: payload, shareUrl });
  } catch (err) {
    console.error('[MASS] Fetch shared playlist failed:', err);
    res.status(500).json({ ok: false, error: 'Unable to load playlist' });
  }
});

// ── Social share landing (2026-07-06) ────────────────────────────────────────
// Share URLs are the app itself: /?t=<recordId> (track), /?al=<album>&ar=<artist>
// (album), /?pl=<name> (curated playlist) and /?share=<shareId> (a member's playlist). Social crawlers don't run JS, so when one of those
// params is present we inject server-rendered OG/Twitter tags into the app
// HTML — the link unfurls with art + title on Facebook/WhatsApp/X/iMessage.
// For humans the same page boots the app (guest mode gives visitors 30 s
// previews + the subscribe funnel); window.__SHARE_TRACK deep-links the app
// straight to the shared track's album with zero extra round-trips.
async function sendShareLanding(req, res, filename) {
  const trackId = String(req.query?.t || '').trim();
  const shareId = normalizeShareId(String(req.query?.share || ''));
  // Album share link (2026-11-27): /?al=<album title>&ar=<artist> — the share icon on covers.
  const albumTitle  = trackId ? '' : String(req.query?.al || '').trim().slice(0, 200);
  // An event QR's album: /?cat=<catalogue number> (lib/event-links.js).
  const albumCat    = (trackId || albumTitle) ? '' : cleanCatalogue(req.query?.cat);
  const albumArtist = String(req.query?.ar || '').trim().slice(0, 200);
  // Curated playlist share link (2026-11-27): /?pl=<playlist name>.
  const publicPlaylistName = (trackId || albumTitle || albumCat) ? '' : String(req.query?.pl || '').trim().slice(0, 200);
  if (!trackId && !shareId && !albumTitle && !albumCat && !publicPlaylistName) return false;

  let ogBlock = '';
  let bootstrap = null;
  let sharePlaylist = null;
  try {
    const origin = resolveRequestOrigin(req) || '';
    if (trackId) {
      const meta = await getTrackShareMeta(trackId);
      if (meta) {
        ogBlock = buildOgTags({
          type: 'music.song',
          url: `${origin}/?t=${encodeURIComponent(meta.recordId)}`,
          title: meta.artist ? `${meta.title} — ${meta.artist}` : meta.title,
          description: `Listen to a preview of ${meta.title}${meta.album ? ` from the album ${meta.album}` : ''} on MAD Music — African music, streamed.`,
          image: meta.artworkUrl,
          audio: GUEST_PREVIEW_ENABLED ? `${origin}/api/preview/${encodeURIComponent(meta.recordId)}` : ''
        });
        bootstrap = { kind: 'track', ...meta };
      }
    } else if (albumTitle || albumCat) {
      // Same lookup (and caches) as GET /api/album. A cover's artist can be a song's artist
      // rather than the album's, so fall back to the title alone.
      let found = (albumTitle && albumArtist) ? await findAlbumItems({ title: albumTitle, artist: albumArtist, limit: 200 }) : null;
      if (!found?.response?.items?.length) found = await findAlbumItems(albumCat ? { cat: albumCat, limit: 200 } : { title: albumTitle, limit: 200 });
      const meta = albumShareMetaFromItems(found?.response?.items);
      if (meta) {
        const qs = new URLSearchParams(albumCat ? { cat: albumCat } : { al: albumTitle, ...(albumArtist ? { ar: albumArtist } : {}) });
        ogBlock = buildOgTags({
          type: 'music.album',
          url: `${origin}/?${qs}`,
          title: meta.albumArtist ? `${meta.album} — ${meta.albumArtist}` : meta.album,
          description: `Listen to the album ${meta.album}${meta.albumArtist ? ` by ${meta.albumArtist}` : ''} on MAD Music — African music, streamed.`,
          image: meta.artworkUrl
        });
        // No recordId: the pages open the album (they key off catalogue) and skip the
        // one-song "taster" card (it keys off recordId).
        bootstrap = { kind: 'album', ...meta };
      }
    } else if (publicPlaylistName) {
      const pl = await findPublicPlaylist(publicPlaylistName);
      if (pl) {
        const image = [pl.imageUrlFull, pl.imageUrl].find((u) => /^https?:\/\//i.test(u || '')) || '';
        const label = String(pl.name).replace(/[-_]+/g, ' ').trim();   // "MAD-About-X" reads "MAD About X"
        ogBlock = buildOgTags({
          type: 'music.playlist',
          url: `${origin}/?${new URLSearchParams({ pl: pl.name })}`,
          title: `${label} — playlist on MAD Music`,
          description: `${pl.trackCount ? `${pl.trackCount} songs. ` : ''}Listen on MAD Music — African music, streamed.`,
          image
        });
        sharePlaylist = { name: pl.name, imageUrl: image, trackCount: pl.trackCount || 0 };
      }
    } else if (shareId) {
      const playlist = await loadPlaylistByShareId(shareId);
      if (playlist) {
        const p = sanitizePlaylistForShare(playlist);
        const firstArt = (p.tracks || [])
          .map((t) => t?.artworkUrl || t?.artwork || '')
          .find((u) => /^https?:\/\//i.test(u)) || '';
        ogBlock = buildOgTags({
          type: 'music.playlist',
          url: `${origin}/?share=${encodeURIComponent(p.shareId)}`,
          title: `${p.name || 'A playlist'} — playlist on MAD Music`,
          description: `${(p.tracks || []).length} tracks, shared with you on MAD Music — African music, streamed.`,
          image: firstArt
        });
      }
    }
  } catch (err) {
    // A failed lookup must never break the page — serve the plain app.
    console.warn('[share] OG build failed:', err?.message || err);
  }

  if (!ogBlock && !bootstrap) return false; // unknown id → plain app

  let html = payFlagFor(res.req, await loadHtml(filename));
  const inject = [
    ogBlock,
    bootstrap ? `<script>window.__SHARE_TRACK=${inlineJson(bootstrap)};</script>` : '',
    sharePlaylist ? `<script>window.__SHARE_PLAYLIST=${inlineJson(sharePlaylist)};</script>` : ''
  ].filter(Boolean).join('\n');
  html = /<head[^>]*>/i.test(html)
    ? html.replace(/<head[^>]*>/i, (m) => `${m}\n${inject}`)
    : `${inject}\n${html}`;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.send(html);
  return true;
}

const MOBILE_UA = /iphone|ipod|android.+mobile|windows phone/i;
// A QR poster's src= becomes the stats campaign "qr-<src>" (bare "qr" with none). Mirrors the
// cleaning in lib/taster-stats.js so the page's own `via` lands in the same bucket.
const qrCampaign = (src) => {
  const c = String(src || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 37);
  return c ? `qr-${c}` : 'qr';
};

// Static site routes — all primary views served from merged app.html
// sendHtml() serves a pre-processed in-memory copy with deploy-stamped asset URLs
app.get('/', async (req, res) => {
  const t = String(req.query?.t || '').trim();
  // A shared track (or an event QR's album) opened on a phone belongs in the mobile app. Crawlers
  // (facebookexternalhit, WhatsApp, Twitterbot) don't match the mobile UA
  // regex, so they read the OG tags from this URL directly.
  if ((t || req.query?.cat) && MOBILE_UA.test(req.headers['user-agent'] || '')) {
    // Forward the whole query string, not just t — share links carry utm_*
    // params (e.g. from YouTube descriptions) that analytics attributes by.
    const qs = new URLSearchParams(
      Object.entries(req.query || {}).map(([k, v]) => [k, String(Array.isArray(v) ? v[0] : v)])
    ).toString();
    return res.redirect(302, `/mobile?${qs}`);
  }
  // Cookie-free funnel: count desktop taster landings server-side (the mobile
  // redirect above is counted once, by the /mobile handler it lands on).
  if (t) bumpTaster({ kind: 'land', campaign: req.query?.utm_campaign, track: t, mobile: false }).catch(() => {});
  if (await sendShareLanding(req, res, 'app.html')) return;
  sendHtml(res, 'app.html');
});
app.get('/modern',   (_req, res) => sendHtml(res, 'app.html'));
app.get('/access',   (_req, res) => sendHtml(res, 'app.html')); // standalone access page (auth.js keys off the path)
app.get('/albums',   (_req, res) => sendHtml(res, 'app.html'));
app.get('/classic',  (_req, res) => sendHtml(res, 'app.html'));
app.get('/jukebox',  (_req, res) => sendHtml(res, 'app.html'));
app.get('/library',  (_req, res) => sendHtml(res, 'app.html')); // library.html never existed — unified app handles this view
// Redirect legacy standalone pages to unified app
app.get('/home',     (_req, res) => res.redirect(301, '/'));
app.get('/mobile',   async (req, res) => {
  const t = String(req.query?.t || '').trim();
  if (t) bumpTaster({ kind: 'land', campaign: req.query?.utm_campaign, track: t, mobile: true }).catch(() => {});
  if (await sendShareLanding(req, res, 'mobile.html')) return;
  sendHtml(res, 'mobile.html');
});
app.get('/m',        (_req, res) => sendHtml(res, 'mobile.html'));
app.get('/ringtone', (_req, res) => sendHtml(res, 'ringtone.html'));
app.get('/privacy',  (_req, res) => sendHtml(res, 'privacy.html')); // required by the app stores; POPIA statement
// The QR-code landing (Ian, 2026-12-01): one poster QR → /go?src=<poster or venue>. Free trial,
// Subscribe, Get the Android app. Each scan is counted against "qr-<src>" in the cookie-free
// taster stats (trials, checkouts and sales that follow are credited by the pages via `via`).
app.get('/go', (req, res) => {
  bumpTaster({ kind: 'land', campaign: qrCampaign(req.query?.src), mobile: MOBILE_UA.test(req.headers['user-agent'] || '') }).catch(() => {});
  sendHtml(res, 'go.html');
});
app.get('/pass', (_req, res) => sendHtml(res, 'pass.html'));               // an event QR's page
app.get('/e/:event', (req, res) => {                                       // the address printed on an event's QR (lib/event-links.js)
  res.set('Cache-Control', 'no-store');
  res.redirect(302, eventLinkTarget(req.params.event));
});
app.get('/offer', (_req, res) => sendHtml(res, 'offer.html'));             // the discount in a "your free pass has ended" email
app.get('/card', (_req, res) => sendHtml(res, 'card.html'));               // a voucher card's QR page
app.get('/admin/cards', (_req, res) => sendHtml(res, 'admin-cards.html')); // asks for the admin key; holds no secrets

// ── Taster funnel beacons ─────────────────────────────────────────────────────
// Cookie-free counterpart to the Umami events: the client pings 'play' when a
// taster visitor presses the big play button. Aggregate counts only — no
// visitor data. Sits behind the general apiLimiter like everything under /api.
app.post('/api/taster/event', express.json({ limit: '2kb' }), async (req, res) => {
  const kind = String(req.body?.kind || '');
  if (kind !== 'play') return res.status(400).json({ ok: false, error: 'Unknown kind' });
  await bumpTaster({ kind, campaign: req.body?.campaign, track: req.body?.t, mobile: !!req.body?.mobile });
  res.json({ ok: true });
});

// Read the aggregate (same admin key as the other /api/admin endpoints).
app.get('/api/taster/report', requireAdminKey, async (_req, res) => {
  res.json({ ok: true, stats: await readTasterStats() });
});

// ========= STARTUP =========
const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const HTTP2_ENABLED = process.env.HTTP2_ENABLED === 'true';
const HTTP2_CERT_PATH = process.env.HTTP2_CERT_PATH || '';
const HTTP2_KEY_PATH = process.env.HTTP2_KEY_PATH || '';
const FM_HOST = process.env.FM_HOST;
const FM_DB = process.env.FM_DB;
const FM_USER = process.env.FM_USER;
const FM_PASS = process.env.FM_PASS;

// Export the configured Express app so tests can drive it via supertest
// without binding a port. The boot block below is gated on MASS_NO_LISTEN.
export { app };

if (process.env.MASS_NO_LISTEN !== 'true') {

if (FM_HOST && FM_DB && FM_USER && FM_PASS) {
  try {
    await ensureToken();
    console.log('[MASS] FileMaker token primed');
  } catch (err) {
    console.warn('[MASS] Initial FileMaker login failed:', err?.message || err);
  }
} else {
  console.warn('[MASS] Skipping initial FileMaker login; missing FM environment variables');
}

try {
  await loadAccessTokens();
  console.log('[MASS] Access tokens loaded successfully');
} catch (err) {
  console.warn('[MASS] Failed to load access tokens:', err);
}

// Pre-warm connections
async function warmConnections() {
  console.log('[MASS] Warming FileMaker connections...');
  try {
    await ensureToken();
    console.log('[MASS] FileMaker connection warmed successfully');
  } catch (err) {
    console.warn('[MASS] Connection warm-up failed:', err.message);
  }
}

function logServerReady(protocolLabel = 'HTTP/1.1') {
  const scheme = protocolLabel.includes('HTTP/2') ? 'https' : 'http';
  console.log(`[MASS] listening on ${scheme}://${HOST}:${PORT} (${protocolLabel})`);
  console.log(`[MASS] Rate limits: ${isDevelopment ? 'DEVELOPMENT (relaxed)' : 'PRODUCTION (strict)'}`);
  if (isDevelopment) {
    console.log('[MASS] - API: 1000 req/15min, Explore: 500 req/5min');
  }
}

await warmConnections();

// Open the semantic album index at boot so the first "Similar albums" request
// isn't slowed by the (one-time) DB open / S3 download. Non-fatal: if the
// artifact is absent the route degrades to an empty rail. Off-thread of listen.
// The visitor-country table (lib/geo.js, "Pay in Rand is for Africa"): loaded in the background
// shortly after boot so no payment waits for it.
warmGeo();

if (SUGGESTIONS_ENABLED || PERSONAL_RAIL_ENABLED) {
  initSemanticIndex()
    .then(() => console.log('[MASS] Semantic suggestion index:', JSON.stringify(semanticIndexStatus())))
    .catch((err) => console.warn('[MASS] Semantic index init failed:', err?.message || err));
}

// Catalogue name index for search "Did you mean…" typo suggestions. Always on
// (no flag): degrades gracefully to no-suggestions when the artifact is absent.
initNameIndex();
console.log('[MASS] Search name index:', JSON.stringify(nameIndexStatus()));

let server = null;
let serverStarted = false;

if (HTTP2_ENABLED) {
  if (HTTP2_CERT_PATH && HTTP2_KEY_PATH) {
    try {
      const [key, cert] = await Promise.all([
        fs.readFile(HTTP2_KEY_PATH),
        fs.readFile(HTTP2_CERT_PATH)
      ]);
      server = http2.createSecureServer({ key, cert, allowHTTP1: true }, app);
      server.listen(PORT, HOST, () => logServerReady('HTTP/2 (ALPN fallback enabled)'));
      serverStarted = true;
    } catch (err) {
      console.warn('[MASS] Failed to start HTTP/2 server, falling back to HTTP/1.1:', err?.message || err);
    }
  } else {
    console.warn('[MASS] HTTP2_ENABLED is true but HTTP2_CERT_PATH or HTTP2_KEY_PATH is missing; falling back to HTTP/1.1');
  }
}

if (!serverStarted) {
  server = http.createServer(app);
  server.listen(PORT, HOST, () => logServerReady('HTTP/1.1'));
}

// ── Trial reminder emails ────────────────────────────────────────────────────
// "Your trial ends tomorrow / has ended" — hourly, first worker only, and only where
// TRIAL_REMINDERS_ENABLED=true (the LIVE service; both sites share one FileMaker).
// Deliberately NOT inside the pre-warm block below: that block only runs with PREWARM_CACHES=true,
// which is off on live — the reminders sat there for their first day and never started.
try {
  const { startTrialReminders } = await import('./lib/trial-reminders.js');
  startTrialReminders();
  const { startPassRenewals } = await import('./lib/pass-renewals.js');   // PASS_RENEWALS_ENABLED=true, live only
  startPassRenewals();
} catch (err) {
  console.warn('[MASS] Trial reminders not started:', err?.message || err);
}

// ── Cache pre-warm ──────────────────────────────────────────────────────────
// Each worker has its own in-memory LRU caches, so every worker needs to warm
// its own. We invoke the in-process SWR warmers directly (no HTTP round-trip)
// and stagger with jitter so a multi-worker cluster doesn't hammer FileMaker
// with simultaneous identical queries.
//
// SWR guarantees that once a cache entry is warm, subsequent requests (even
// hours later, when the soft TTL has elapsed) return stale-immediately while
// the refresh runs in the background. First-request latency ≈ 0 after warm.
//
// Memory note: each pre-warmed SWR entry costs ~MBs (trending pulls up to 400
// enriched track records). On the 512 MB Render tier we'd rather pay first-
// request latency than sit at the memory ceiling forever, so pre-warm is OFF
// by default and gated on PREWARM_CACHES=true. When more than one worker is
// running, only worker 0 pre-warms so we don't multiply the cost.
if (process.env.PREWARM_CACHES === 'true' && (process.env.WORKER_INDEX || '0') === '0') {
  const { featuredWarmers }         = await import('./routes/catalog/featured.js');
  const { trendingWarmer }          = await import('./routes/catalog/trending.js');
  const { genresWarmer }            = await import('./routes/catalog/genres.js');
  const { publicPlaylistsWarmer }   = await import('./routes/catalog/discovery.js');
  const { exploreWarmer }           = await import('./routes/catalog/search.js');
  const { usePostgresMetadata }     = await import('./lib/metadata-source.js');

  const workerJitter = Math.floor(Math.random() * 2000); // 0–2s per-worker jitter

  async function prewarm(label, fn, baseDelayMs) {
    await new Promise((r) => setTimeout(r, baseDelayMs + workerJitter));
    const started = Date.now();
    try {
      await fn();
      console.log(`[MASS] ${label} cache pre-warmed (${Date.now() - started}ms)`);
    } catch (err) {
      console.warn(`[MASS] ${label} pre-warm failed:`, err?.message || err);
    }
  }

  // Ordered by user-visibility: the homepage hits featured + trending first,
  // so warm those before the longer/less-urgent genre scan.
  prewarm('Featured',         featuredWarmers.featured,    1000);
  prewarm('Trending',         trendingWarmer,              2000);
  prewarm('New Releases',     featuredWarmers.newReleases, 3000);
  prewarm('Singles',          featuredWarmers.singles,     3500);
  prewarm('Global Favorites', featuredWarmers.globalFavorites, 3750);
  prewarm('G100',             featuredWarmers.g100,        4000);
  prewarm('Public Playlists', publicPlaylistsWarmer,       5000);
  prewarm('Explore decades',  exploreWarmer,               6000);
  prewarm('Genres',           genresWarmer,                8000);


  // The albums home view requests a RANDOM decade per load, so all 8 explore
  // entries must stay warm — the hour hard-TTL would otherwise evict them on
  // quiet sites and the next visitor pays the full cold load for the grid.
  // Re-warm just inside the 10-min soft TTL so entries are always fresh.
  // Postgres-mode only: with the year index each decade is milliseconds, but
  // in FileMaker mode this would be 8 recurring FM finds we don't need (the
  // boot-time warm above still runs everywhere).
  if (usePostgresMetadata()) {
    setInterval(() => {
      exploreWarmer().catch((err) => console.warn('[MASS] Explore re-warm failed:', err?.message || err));
    }, 9 * 60 * 1000).unref();
  }
  // Maddie's semantic shelves: download the index + load the embedding model
  // once at boot, off the request path — the first visitor must never pay the
  // cold start (which 502'd at the proxy and, under concurrent retries,
  // OOM'd the 512 MB canary).
  if (MADDIE_ENABLED) {
    setTimeout(async () => {
      try {
        const { warmSemanticShelves } = await import('./lib/semantic-shelves.js');
        warmSemanticShelves();
      } catch (err) {
        console.warn('[MASS] Maddie shelves pre-warm failed:', err?.message || err);
      }
      // Self-diagnostic: exercise the exact internal path Maddie's tools use
      // (loopback self-fetch). Doubles as a pre-warm for the artist-bio and
      // search caches, and prints a per-endpoint verdict to the logs.
      try {
        const { maddieSelfCheck } = await import('./routes/maddie.js');
        await maddieSelfCheck();
      } catch (err) {
        console.warn('[MASS] Maddie self-check failed to run:', err?.message || err);
      }
    }, 10000);
  }
} else {
  console.log('[MASS] Cache pre-warm disabled (set PREWARM_CACHES=true to enable). SWR caches will fill on first request.');
}
// ────────────────────────────────────────────────────────────────────────────

// ============================================================================
// GRACEFUL SHUTDOWN HANDLERS
// ============================================================================

// Drain in-flight requests before tearing anything down.
//
// This used to fire server.close() without awaiting it and then close the FM and
// PG pools immediately, so every deploy cut live audio streams mid-response and
// pulled the pools out from under queries that were still running. server.close()
// stops accepting NEW connections and calls back once existing ones finish, so it
// has to be awaited — with a ceiling, because a long-lived audio stream would
// otherwise hold the process open past the platform's own kill timeout.
const SHUTDOWN_DRAIN_MS = Number.parseInt(process.env.SHUTDOWN_DRAIN_MS || '', 10) || 10000;

let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;          // a second SIGTERM must not race the first
  shuttingDown = true;
  console.log(`[MASS] ${signal} received, shutting down gracefully...`);

  if (server) {
    const drained = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        console.warn(`[MASS] drain timeout after ${SHUTDOWN_DRAIN_MS}ms — closing anyway`);
        resolve(false);
      }, SHUTDOWN_DRAIN_MS);
      timer.unref?.();
      server.close(() => { clearTimeout(timer); resolve(true); });
    });
    console.log(drained ? '[MASS] HTTP server closed cleanly' : '[MASS] HTTP server closed with requests still in flight');
  }

  await closeFmPool();
  await closePgPool();
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

} // end of if (MASS_NO_LISTEN !== 'true')
