// routes/catalog/genres.js — /genres
//
// The distinct Local Genre values of songs a listener can see and play. Cold fetch reads the
// whole catalogue (~67k records, ~135 FM pages, a few at a time), so we wrap it in SWR: users
// only wait that long once, on the very first request after startup. After that, every request
// returns instantly — stale-while-revalidate refreshes in the background.
//
// 2026-12-03 (Ian: genres amended in FileMaker showed on the test site but not live). Two causes:
//   • Live (Postgres) kept its list for 24 h, so a list loaded before the nightly catalogue sync
//     went on showing yesterday's genres (102 names; the database held 45). Postgres mode now
//     keeps it 1 h: the query is quick there, and a sync shows up the same morning.
//   • This FileMaker path stopped after 20 pages (10,000 of ~67k records), so real genres such
//     as Amapiano and Gqom were missing. It now reads everything, a few pages at a time, and
//     keeps a genre only when a song with it can be seen and played.
//
import { Router } from 'express';
import { fmPost } from '../../fm-client.js';
import { FM_LAYOUT, applyVisibility, recordIsVisible } from '../../lib/fm-fields.js';
import { hasValidAudio } from '../../lib/track.js';
import { parsePositiveInt } from '../../lib/format.js';
import { createSwrCache } from '../../lib/swr-cache.js';
import { createLogger } from '../../lib/logger.js';
import { usePostgresMetadata } from '../../lib/metadata-source.js';
import { pgGenres } from '../../lib/catalog-store-pg.js';

const router    = Router();
const log       = createLogger('genres');
const GENRE_FIELD = 'Local Genre';
const BATCH_SIZE  = 500;
const MAX_PAGES   = 400; // safety cap: 200 000 records
const CONCURRENCY = 6;   // FM pages fetched at once — never the whole catalogue in one burst
const GENRE_TTL_MS = parsePositiveInt(
  process.env.GENRE_LIST_CACHE_TTL_MS,
  usePostgresMetadata() ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000,   // see the note above
);

async function fetchPage(query, offset) {
  try {
    const res  = await fmPost(`/layouts/${encodeURIComponent(FM_LAYOUT)}/_find`, {
      query: [query], limit: BATCH_SIZE, offset
    });
    const json = await res.json().catch(() => ({}));
    const fmCode = String(json?.messages?.[0]?.code || '');
    if (!res.ok && fmCode !== '401') {
      log.warn(`Page offset=${offset} FM error code=${fmCode} msg=${json?.messages?.[0]?.message}`);
      return { data: [], foundCount: 0 };
    }
    return {
      data:       json?.response?.data || [],
      foundCount: json?.response?.dataInfo?.foundCount || 0
    };
  } catch (err) {
    log.warn(`Page offset=${offset} threw:`, err?.message);
    return { data: [], foundCount: 0 };
  }
}

async function fetchAllGenres() {
  if (usePostgresMetadata()) return pgGenres();
  const query = applyVisibility({ [GENRE_FIELD]: '*' });

  // First page — kicks off to discover foundCount
  const first = await fetchPage(query, 1);
  const foundCount = first.foundCount || first.data.length;
  const totalPages = Math.min(Math.ceil(foundCount / BATCH_SIZE), MAX_PAGES);
  log.debug(`foundCount=${foundCount} firstBatch=${first.data.length} totalPages=${totalPages}`);

  const genreSet = new Set();
  const take = (data) => data.forEach((r) => {
    const f = r.fieldData || {};
    const g = (f[GENRE_FIELD] || '').trim();
    if (g && !genreSet.has(g) && recordIsVisible(f) && hasValidAudio(f)) genreSet.add(g);
  });
  take(first.data);

  // Remaining pages, a few at a time
  const offsets = [];
  for (let page = 1; page < totalPages; page++) offsets.push(page * BATCH_SIZE + 1);
  for (let i = 0; i < offsets.length; i += CONCURRENCY) {
    const results = await Promise.all(offsets.slice(i, i + CONCURRENCY).map((o) => fetchPage(query, o)));
    results.forEach(({ data }) => take(data));
  }

  return {
    genres:     Array.from(genreSet).sort((a, b) => a.localeCompare(b)),
    foundCount,
    totalPages
  };
}

// ── SWR cache ───────────────────────────────────────────────────────────────
const genresSwr = createSwrCache({
  ttlMs: GENRE_TTL_MS,
  max:   2,
  label: 'genres',
  name:  'genres',
  loader: async () => {
    const { genres, foundCount, totalPages } = await fetchAllGenres();
    log.debug(`Loaded ${genres.length} genres from ${foundCount} records across ${totalPages} pages`);
    return { genres, foundCount, totalPages };
  }
});

export const genresWarmer = () => genresSwr.get('default');

// ── GET /genres ─────────────────────────────────────────────────────────────
router.get('/genres', async (req, res) => {
  const refresh = req.query.refresh === '1';
  if (refresh) genresSwr.cache.delete('default');

  try {
    const { value, state } = await genresSwr.get('default');
    res.setHeader('X-Cache-State', state);
    // Genre list is user-agnostic and rarely changes — short shared cache.
    res.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=3600');
    if (req.query.debug === '1') {
      return res.json({ ...value, genreCount: value.genres.length });
    }
    return res.json({ genres: value.genres });
  } catch (err) {
    log.error('Error:', err);
    res.status(500).json({ error: 'Failed to fetch genres', detail: err?.message || String(err) });
  }
});

export default router;
