// routes/catalog/discovery.js — /random-songs, /public-playlists, /album, /missing-audio-songs
import { Router } from 'express';
import { randomInt } from 'node:crypto';
import { fmPost, fmFindRecords } from '../../fm-client.js';
import { albumCache, albumMissCache, randomSongsPoolCache } from '../../cache.js';
import { hasValidAudio, hasValidArtwork, resolvePlayableSrc, resolveArtworkSrc, thumbArtworkUrl } from '../../lib/track.js';
import {
  FM_LAYOUT, FM_PLAYLIST_ART_LAYOUT,
  firstNonEmpty, AUDIO_FIELD_CANDIDATES, ARTWORK_FIELD_CANDIDATES,
  CATALOGUE_FIELD_CANDIDATES, pickFieldValueCaseInsensitive
} from '../../lib/fm-fields.js';
import { fmErrorToHttpStatus } from '../../lib/http.js';
import { validateQueryString, fmExactMatch } from '../../lib/validators.js';
import { resolvePlaylistImage, buildPlaylistArtMap, playlistArtLookup,
         buildPlaylistCategoryMap, playlistCategoryLookup } from '../../lib/playlist.js';
import { createSwrCache } from '../../lib/swr-cache.js';
import { createLogger } from '../../lib/logger.js';
import { parsePositiveInt } from '../../lib/format.js';
import { usePostgresMetadata } from '../../lib/metadata-source.js';
import { pgFind, pgRandomPool, pgMissingAudio } from '../../lib/catalog-store-pg.js';
import { recordIsVisible } from '../../lib/fm-fields.js';

const router       = Router();

// In production, never leak internal/FM error detail to public catalogue callers.
const IS_PROD = process.env.NODE_ENV === 'production';
const safeDetail = (detail) => (IS_PROD ? undefined : detail);

const log          = createLogger('public-playlists');
const logRandom    = createLogger('random-songs');
const logMissing   = createLogger('missing-audio');
const logAlbum     = createLogger('album');

// Aggressive TTLs with SWR — serve instantly, refresh in background.
const PUBLIC_PLAYLISTS_LIST_TTL_MS   = parsePositiveInt(process.env.PUBLIC_PLAYLISTS_LIST_TTL_MS,   60 * 60 * 1000); // 60 min
const PUBLIC_PLAYLISTS_TRACKS_TTL_MS = parsePositiveInt(process.env.PUBLIC_PLAYLISTS_TRACKS_TTL_MS, 30 * 60 * 1000); // 30 min

// FM-managed playlist covers (API_Playlist_Art). Default OFF — until the layout
// exists, playlist art keeps resolving from the local files in public/img/playlists.
// When on, an FM Image_S3_URL overrides the file for that playlist (editors change
// covers in FileMaker, no deploy). Cached ~10 min; FM outage → last good / files.
const PLAYLIST_ART_ENABLED = process.env.PLAYLIST_ART_ENABLED === 'true';

// A playlist isn't public until it has a cover (default ON). The cover is the
// publish switch: editors tag tracks in FM whenever they like, but the playlist
// only appears once its art exists (FM API_Playlist_Art or a local file) — no
// more half-dressed playlists on the rails while the art department catches up.
// Set PLAYLISTS_REQUIRE_ART=false to show artless playlists again.
const PLAYLISTS_REQUIRE_ART = process.env.PLAYLISTS_REQUIRE_ART !== 'false';

// Returns BOTH maps from the one find — the art URL and the Category that
// decides the rail — so a rail filter costs no extra FM round trip.
async function loadPlaylistArtMap() {
  if (!PLAYLIST_ART_ENABLED) return { art: new Map(), category: new Map() };
  const res = await fmFindRecords(FM_PLAYLIST_ART_LAYOUT, [{ Active: '1' }], { limit: 500 });
  const records = res?.data || [];      // FM 102 (layout missing) → empty → file fallback
  return { art: buildPlaylistArtMap(records), category: buildPlaylistCategoryMap(records) };
}

const playlistArtSwr = createSwrCache({
  ttlMs: 10 * 60 * 1000,
  max: 2,
  label: 'playlist-art',
  name: 'playlistArt',
  loader: () => loadPlaylistArtMap()
});

// Cryptographically safe Fisher-Yates shuffle
function cryptoShuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(0, i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ── Random-songs helpers ──────────────────────────────────────────────────────

function deduplicateByAlbumArtist(records, count) {
  const seenAlbums  = new Set();
  const seenArtists = new Set();
  const deduped = [];
  for (const record of records) {
    const fields = record.fieldData || {};
    const artist   = (firstNonEmpty(fields, ['Album Artist', 'Tape Files::Album Artist', 'Artist']) || '').toLowerCase().trim();
    const album    = (firstNonEmpty(fields, ['Album Title',  'Tape Files::Album Title',  'Album'])  || '').toLowerCase().trim();
    const albumKey = `${album}|||${artist}`;
    if (seenAlbums.has(albumKey) || seenArtists.has(artist)) continue;
    seenAlbums.add(albumKey);
    seenArtists.add(artist);
    deduped.push(record);
    if (deduped.length >= count) break;
  }
  return deduped;
}

// Fetch a pool of songs from FM for a given genre key, bypassing the pool cache.
// Returns { error, data, msg, code } — same shape as before.
async function fetchPoolFromFM(genres) {
  if (usePostgresMetadata()) return pgRandomPool(genres);
  if (genres.length > 0) {
    const genreFieldCandidates = ['Local Genre', 'Song Files::Local Genre'];
    for (const field of genreFieldCandidates) {
      const query = genres.map(genre => ({ [field]: `*${genre}*` }));
      const response = await fmPost(`/layouts/${encodeURIComponent(FM_LAYOUT)}/_find`, { query, limit: 500 });
      const json = await response.json().catch(() => ({}));
      if (response.ok) {
        logRandom.debug(`pool fetch (genre "${field}"): ${json?.response?.data?.length ?? 0} records from FM`);
        return { error: false, data: json?.response?.data || [] };
      }
    }
    return { error: true, msg: 'No valid genre field found', code: null };
  }

  // No genre filter — pick a random window across the full catalogue
  const query = [{ 'Album Title': '*' }];
  const countResponse = await fmPost(`/layouts/${encodeURIComponent(FM_LAYOUT)}/_find`, { query, limit: 1 });
  const countJson = await countResponse.json().catch(() => ({}));
  if (!countResponse.ok) {
    const msg = countJson?.messages?.[0]?.message || 'FM error';
    const code = countJson?.messages?.[0]?.code;
    return { error: true, msg, code };
  }

  const totalRecords = countJson?.response?.dataInfo?.foundCount || 0;
  const windowSize   = Math.min(Math.max(500, 600), 1000);
  const maxStart     = Math.max(1, totalRecords - windowSize + 1);
  const randStart    = randomInt(1, Math.max(2, maxStart + 1));

  const response = await fmPost(`/layouts/${encodeURIComponent(FM_LAYOUT)}/_find`, { query, limit: windowSize, offset: randStart });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) {
    const msg = json?.messages?.[0]?.message || 'FM error';
    const code = json?.messages?.[0]?.code;
    return { error: true, msg, code };
  }
  logRandom.debug(`pool fetch (no genre): ${json?.response?.data?.length ?? 0} records from FM`);
  return { error: false, data: json?.response?.data || [] };
}

// In-flight promise map — prevents thundering herd: if 50 requests arrive
// simultaneously for the same cache key, only one FM call goes out.
const poolInflight = new Map();

async function getPool(cacheKey, genres) {
  const cached = randomSongsPoolCache.get(cacheKey);
  if (cached) return cached;

  // Check if there's already a request in flight for this key
  if (poolInflight.has(cacheKey)) {
    return poolInflight.get(cacheKey);
  }

  const promise = fetchPoolFromFM(genres).then(result => {
    poolInflight.delete(cacheKey);
    if (!result.error && result.data.length > 0) {
      randomSongsPoolCache.set(cacheKey, result);
    }
    return result;
  }).catch(err => {
    poolInflight.delete(cacheKey);
    throw err;
  });

  poolInflight.set(cacheKey, promise);
  return promise;
}

// Legacy wrappers kept so the router logic below stays readable
async function fetchSongsByGenre(genres, _fetchLimit) {
  const cacheKey = `genre:${genres.sort().join(',')}`;
  const result = await getPool(cacheKey, genres);
  if (result.error) return null;
  return result.data;
}

async function fetchRandomSongsData(_count) {
  const result = await getPool('all', []);
  return result;
}

// ── GET /random-songs ─────────────────────────────────────────────────────────
router.get('/random-songs', async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');

    const countParam = Number.parseInt(req.query.count || '12', 10);
    const count = Number.isFinite(countParam) ? Math.max(1, Math.min(100, countParam)) : 12;

    const genreParam = (req.query.genre || req.query.genres || '').toString().trim();
    const genres = genreParam.split(',').map(g => g.trim()).filter(Boolean);

    const genreStr = genres.length ? ` (genres: ${genres.join(', ')})` : '';
    logRandom.debug(`requesting ${count} songs${genreStr}`);

    // fresh=1 → a MANUAL refresh: rotate the pool now instead of serving the
    // 60 s-cached window. Without this, refresh reshuffled the same ~600-track
    // pool (page-sampled, so album-clumped) and users saw the same deck
    // ("refresh does not load new albums", 2026-07-29). The inflight map still
    // dedups concurrent fresh requests, so this can't stampede the store.
    if (req.query.fresh === '1') {
      randomSongsPoolCache.delete(genres.length ? `genre:${[...genres].sort().join(',')}` : 'all');
    }

    let data = [];

    if (genres.length > 0) {
      const genreData = await fetchSongsByGenre(genres, count * 3);
      if (genreData === null) {
        logRandom.error('No valid genre field found on layout');
        return res.status(500).json({ ok: false, error: 'Genre filtering not supported on this layout' });
      }
      data = genreData;
    } else {
      const result = await fetchRandomSongsData(count);
      if (result.error) {
        logRandom.error(`FileMaker error: ${result.msg} (${result.code})`);
        return res.status(500).json({ ok: false, error: result.msg, code: result.code });
      }
      data = result.data;
    }

    // recordIsVisible carries the client's ISRC + UPC + cover rule — shuffle
    // refills and random rails must not slip in songs hidden everywhere else.
    const validRecords = data.filter(record => {
      const fields = record.fieldData || {};
      return recordIsVisible(fields) && hasValidAudio(fields) && hasValidArtwork(fields);
    });

    const shuffled = cryptoShuffle(validRecords);
    const selected = deduplicateByAlbumArtist(shuffled, count);

    const items = selected.map(record => {
      const fields = record.fieldData || {};
      const recordId = String(record.recordId || '');
      const albumArtist = firstNonEmpty(fields, ['Album Artist', 'Tape Files::Album Artist', 'Artist']);
      const trackArtist = firstNonEmpty(fields, ['Track Artist', 'Artist']) || albumArtist;
      const albumTitle = firstNonEmpty(fields, ['Album Title', 'Tape Files::Album Title', 'Album']);
      const trackName = firstNonEmpty(fields, ['Track Name', 'Tape Files::Track Name', 'Song Title', 'Title']);
      const catalogue = firstNonEmpty(fields, CATALOGUE_FIELD_CANDIDATES);
      const genre = firstNonEmpty(fields, ['Local Genre', 'Song Files::Local Genre']);
      const audioInfo = pickFieldValueCaseInsensitive(fields, AUDIO_FIELD_CANDIDATES);
      const artworkInfo = pickFieldValueCaseInsensitive(fields, ARTWORK_FIELD_CANDIDATES);
      const audioSrc = resolvePlayableSrc(audioInfo.value);
      const artworkSrc = resolveArtworkSrc(artworkInfo.value);

      return {
        recordId,
        fields: {
          'Track Artist': trackArtist,
          'Album Artist': albumArtist,
          'Album Title': albumTitle,
          'Track Name': trackName,
          'Catalogue': catalogue,
          'Local Genre': genre,
          [audioInfo.field]: audioInfo.value,
          [artworkInfo.field]: artworkInfo.value
        },
        audioSrc,
        artworkSrc
      };
    }).filter(item => item.audioSrc && item.artworkSrc);

    logRandom.debug(`returning ${items.length} songs`);
    res.json({ ok: true, items, count: items.length });
  } catch (err) {
    logRandom.error('Error:', err);
    const detail = err?.message || String(err);
    res.status(500).json({ ok: false, error: 'Failed to fetch random songs', detail: safeDetail(detail) });
  }
});

// ── GET /public-playlists ─────────────────────────────────────────────────────
// Two code paths, each SWR-wrapped:
//   - ?name=X      → tracks belonging to that playlist
//   - (no name)    → list of all playlist names with track counts + images
// Both return stale-instantly while a fresh fetch refreshes in the background.

async function loadPlaylistTracks(name) {
  const result = usePostgresMetadata()
    ? await pgFind([{ 'PublicPlaylist': fmExactMatch(name) }], { limit: 2000 })
    : await fmFindRecords(
        FM_LAYOUT,
        [{ 'PublicPlaylist': fmExactMatch(name) }],
        { limit: 2000, offset: 1 }
      );
  if (!result.ok) {
    const err = new Error('Playlist not found or FM error');
    err.statusCode = 404;
    throw err;
  }
  const rawTracks = result.data
    // recordIsVisible carries the client's eligibility rule (ISRC + UPC +
    // cover) as well as the Visibility field. Public playlists read through
    // pgFind/fmFindRecords, neither of which filters — which is why songs with
    // no cover kept turning up here when they appeared nowhere else.
    .filter(r => recordIsVisible(r.fieldData || {}))
    .filter(r => hasValidAudio(r.fieldData || {}))
    .map(r => {
      const f           = r.fieldData || {};
      const audioInfo   = pickFieldValueCaseInsensitive(f, AUDIO_FIELD_CANDIDATES);
      const artworkInfo = pickFieldValueCaseInsensitive(f, ARTWORK_FIELD_CANDIDATES);
      const artworkSrc  = resolveArtworkSrc(artworkInfo.value) || artworkInfo.value || '';
      const orderRaw    = f['PublicPlaylistOrder'];
      const playlistOrder = (orderRaw !== undefined && orderRaw !== '' && orderRaw !== null)
        ? Number(orderRaw) : null;
      return {
        recordId:      r.recordId,
        trackRecordId: r.recordId,
        playlistOrder,
        name:        firstNonEmpty(f, ['Track Name', 'Tape Files::Track Name', 'Song Title']) || 'Unknown Track',
        albumTitle:  firstNonEmpty(f, ['Album Title', 'Tape Files::Album Title', 'Album']) || '',
        albumArtist: firstNonEmpty(f, ['Album Artist', 'Tape Files::Album Artist', 'Artist']) || '',
        trackArtist: f['Track Artist'] || firstNonEmpty(f, ['Album Artist', 'Tape Files::Album Artist']) || '',
        mp3:         audioInfo.value || '',
        resolvedSrc: resolvePlayableSrc(audioInfo.value),
        picture:     artworkSrc,
        artwork:     artworkSrc
      };
    });

  const hasOrder = rawTracks.some(t => t.playlistOrder !== null && Number.isFinite(t.playlistOrder));
  const tracks = hasOrder
    ? rawTracks.slice().sort((a, b) => {
        const aHas = a.playlistOrder !== null && Number.isFinite(a.playlistOrder);
        const bHas = b.playlistOrder !== null && Number.isFinite(b.playlistOrder);
        if (aHas && bHas) return a.playlistOrder - b.playlistOrder;
        if (aHas) return -1;
        if (bHas) return 1;
        return 0;
      })
    : rawTracks;

  log.debug(`"${name}" → ${tracks.length} tracks, ordered=${hasOrder}`);
  return { ok: true, tracks };
}

async function loadPlaylistListPayload() {
  const result = usePostgresMetadata()
    ? await pgFind([{ 'PublicPlaylist': '*' }], { limit: 2000 })
    : await fmFindRecords(
        FM_LAYOUT,
        [{ 'PublicPlaylist': '*' }],
        { limit: 2000, offset: 1 }
      );
  if (!result.ok) {
    throw new Error('Failed to load public playlists from FileMaker');
  }

  const playlistMap = new Map();
  for (const r of result.data) {
    const name = (r.fieldData?.PublicPlaylist || '').trim();
    if (!name) continue;
    if (!playlistMap.has(name)) {
      playlistMap.set(name, { name, trackCount: 0, order: null });
    }
    const entry = playlistMap.get(name);
    entry.trackCount += 1;
    if (entry.order === null) {
      const orderRaw = r.fieldData?.PublicPlaylistOrder;
      if (orderRaw !== undefined && orderRaw !== '' && orderRaw !== null) {
        const parsed = Number(orderRaw);
        if (Number.isFinite(parsed)) entry.order = parsed;
      }
    }
  }

  const allEntries  = Array.from(playlistMap.values());
  const rawPlaylists = allEntries
    .sort((a, b) => {
      const aHas = a.order !== null && Number.isFinite(a.order);
      const bHas = b.order !== null && Number.isFinite(b.order);
      if (aHas && bHas) return a.order - b.order;
      if (aHas) return -1;
      if (bHas) return 1;
      return 0;
    });
  // FM-managed cover (if enabled + present) overrides the file-based one.
  const artResult = await playlistArtSwr.get('map').catch(() => ({ value: null }));
  const artMap = artResult.value?.art      || new Map();
  const catMap = artResult.value?.category || new Map();
  const withArt = await Promise.all(
    rawPlaylists.map(async (pl) => {
      const masterUrl = playlistArtLookup(artMap, pl.name) || await resolvePlaylistImage(pl.name) || null;
      // Rail cards need ~300px, but the masters are 2–2.5MB JPEGs (the 14-cover
      // rail was 31MB per fresh load, measured 2026-07-19). Serve the resized/
      // derivative; keep the master in imageUrlFull for any hero-size consumer.
      return {
        ...pl,
        category: playlistCategoryLookup(catMap, pl.name),
        imageUrl: process.env.ARTWORK_THUMBS === 'true' ? thumbArtworkUrl(masterUrl, 300) : masterUrl,
        imageUrlFull: masterUrl
      };
    })
  );
  const playlists = PLAYLISTS_REQUIRE_ART ? withArt.filter(pl => pl.imageUrl) : withArt;
  const hidden = withArt.length - playlists.length;
  if (hidden > 0) {
    log.info(`${hidden} playlist(s) hidden pending artwork: ${withArt.filter(pl => !pl.imageUrl).map(pl => pl.name).join(', ')}`);
  }
  log.debug(`${playlists.length} playlists loaded`);
  return { ok: true, playlists };
}

const publicPlaylistTracksSwr = createSwrCache({
  ttlMs: PUBLIC_PLAYLISTS_TRACKS_TTL_MS,
  max:   200,
  label: 'public-playlist-tracks',
  name:  'publicPlaylistTracks',
  loader: (key) => loadPlaylistTracks(key.slice('tracks:'.length))
});

const publicPlaylistListSwr = createSwrCache({
  ttlMs: PUBLIC_PLAYLISTS_LIST_TTL_MS,
  max:   2,
  label: 'public-playlist-list',
  name:  'publicPlaylistList',
  loader: () => loadPlaylistListPayload()
});

export const publicPlaylistsWarmer = () => publicPlaylistListSwr.get('list');

// One curated playlist by name, from the SAME cached list the rails use — for the playlist
// share landing (server.js). Hidden playlists (no cover yet) are not in that list, so a link
// to one is simply not found. Returns the list entry or null.
export async function findPublicPlaylist(name) {
  const want = String(name || '').trim().toLowerCase();
  if (!want) return null;
  const { value } = await publicPlaylistListSwr.get('list');
  return (value?.playlists || []).find(pl => String(pl.name || '').trim().toLowerCase() === want) || null;
}

router.get('/public-playlists', async (req, res) => {
  try {
    const nameParam  = (req.query.name || '').toString().trim();
    const limitParam = Number.parseInt((req.query.limit || '100'), 10);
    const limit      = Number.isFinite(limitParam) ? Math.max(1, Math.min(2000, limitParam)) : 100;
    const bustCache  = req.query.bust === '1' || req.query.bust === 'true';

    if (nameParam) {
      const key = `tracks:${nameParam}`;
      if (bustCache) publicPlaylistTracksSwr.cache.delete(key);
      const { value, state } = await publicPlaylistTracksSwr.get(key);
      res.setHeader('X-Cache-State', state);
      return res.json(value);
    }

    const key = 'list';
    if (bustCache) publicPlaylistListSwr.cache.delete(key);
    const { value, state } = await publicPlaylistListSwr.get(key);
    res.setHeader('X-Cache-State', state);

    // ?category=Artist|Scene|Decade|Theme — one cached list, many rails.
    // Filtering here rather than per-rail in the frontend means a playlist can
    // only ever appear on the rail its Category names. Without it every rail
    // showed EVERY playlist, and the MAD About rail silently absorbed the first
    // Scene playlists the moment they were given covers.
    const categoryParam = (req.query.category || '').toString().trim();
    if (categoryParam && Array.isArray(value.playlists)) {
      const want = categoryParam.toLowerCase();
      // Bridge: playlists predating the Category field are uncategorised, and
      // the MAD-About-<artist> naming already states the answer. Drop this once
      // every playlist carries a Category.
      const legacyArtist = (pl) => !pl.category && want === 'artist' && /^MAD[\s_-]*About/i.test(pl.name || '');
      // Scenes were renamed Themes (2026-08-04). A transitional alias let
      // 'Theme' also match 'Scene' while the FM values were changed by hand;
      // removed once every playlist read Theme, so a stray 'Scene' now shows up
      // as a missing playlist rather than passing silently as a Theme.
      const filtered = value.playlists.filter(pl =>
        String(pl.category || '').toLowerCase() === want || legacyArtist(pl));
      return res.json({ ...value, playlists: filtered.slice(0, limit) });
    }
    // Apply limit to the list view (tracks view already respects fm limit in the query).
    if (Array.isArray(value.playlists) && value.playlists.length > limit) {
      return res.json({ ...value, playlists: value.playlists.slice(0, limit) });
    }
    return res.json(value);
  } catch (err) {
    const status = err?.statusCode || 500;
    if (status >= 500) log.error('fetch failed:', err);
    res.status(status).json({ ok: false, error: err?.message || 'Failed to load public playlists' });
  }
});

// ── GET /missing-audio-songs ──────────────────────────────────────────────────
router.get('/missing-audio-songs', async (req, res) => {
  try {
    const count = Math.max(1, Math.min(50, Number.parseInt(req.query.count || '12', 10)));

    const fetchLimit = count * 20;
    const maxOffset = 10000;
    const randomOffset = randomInt(1, maxOffset + 1);

    logMissing.debug(`fetching ${fetchLimit} records from offset ${randomOffset}`);

    const rawData = usePostgresMetadata()
      ? await pgMissingAudio(count)
      : (await fmFindRecords(FM_LAYOUT, [{ 'Album Title': '*' }], {
          limit: fetchLimit,
          offset: randomOffset
        }))?.data || [];
    logMissing.debug(`fetched ${rawData.length} total records`);

    const missingAudioRecords = rawData.filter(record => {
      const fields = record.fieldData || {};
      return !hasValidAudio(fields);
    });

    logMissing.debug(`found ${missingAudioRecords.length} songs without audio out of ${rawData.length} total`);

    const shuffled = cryptoShuffle(missingAudioRecords);
    const selected = shuffled.slice(0, count);

    const items = selected.map(record => ({
      recordId: record.recordId,
      modId: record.modId,
      fields: record.fieldData || {}
    }));

    logMissing.debug(`returning ${items.length} songs`);
    return res.json({ ok: true, items, total: items.length });
  } catch (err) {
    logMissing.error('Error:', err);
    const detail = err?.message || String(err);
    return res.status(500).json({ error: 'Missing audio songs failed', status: 500, detail: safeDetail(detail) });
  }
});

// ── GET /album ────────────────────────────────────────────────────────────────
router.get('/album', async (req, res) => {
  try {
    const catValidation = validateQueryString(req.query.cat, 'cat', 100);
    if (!catValidation.ok) {
      return res.status(400).json({ error: catValidation.reason });
    }
    const titleValidation = validateQueryString(req.query.title, 'title', 200);
    if (!titleValidation.ok) {
      return res.status(400).json({ error: titleValidation.reason });
    }
    const artistValidation = validateQueryString(req.query.artist, 'artist', 200);
    if (!artistValidation.ok) {
      return res.status(400).json({ error: artistValidation.reason });
    }

    const limit = Math.max(1, Math.min(1000, Number.parseInt(req.query.limit || '100', 10)));
    const found = await findAlbumItems({
      cat: catValidation.value, title: titleValidation.value, artist: artistValidation.value, limit
    });
    if (found.error) return res.status(found.error.status).json(found.error.body);
    if (found.cached) res.setHeader('X-Cache-Hit', 'true');
    return res.json(found.response);
  } catch (err) {
    const detail = err?.message || String(err);
    return res.status(500).json({ error: 'Album lookup failed', status: 500, detail: safeDetail(detail) });
  }
});

// The album lookup behind GET /album, shared with the album share landing (server.js) so a
// shared album link reads through the SAME caches — no second read path. Returns
// { response, cached } or { error: { status, body } }. Throws on unexpected failures.
export async function findAlbumItems({ cat = '', title = '', artist = '', limit = 100 } = {}) {
  const cacheKey = `album:${cat}:${title}:${artist}:${limit}`;
  const cached = albumCache.get(cacheKey) || albumMissCache.get(cacheKey);
  if (cached) {
    logAlbum.debug(`cache hit: ${cacheKey.slice(0, 50)}...`);
    return { response: cached, cached: true };
  }

  let queries = [];

  // Catalogue numbers match EXACTLY (2026-09-30). A plain find is "starts with" in FileMaker (and
  // mirrored in Postgres), so cat=BL 30 also returned BL 300, 302, 303, 304, 308A/B, 30A/30B — six
  // albums — and a YouTube song link for The Creations' "Groovy Love" (BL 30) opened Abafana Base
  // Goli's single (BL 302), whichever came first. Postgres reads '==' literally, so it gets the raw
  // value; FileMaker gets the escaped form.
  if (cat) {
    queries = [{ 'Reference Catalogue Number': usePostgresMetadata() ? '==' + cat : fmExactMatch(cat) }];
  } else if (title && artist) {
    queries = [{ 'Album Title': title, 'Album Artist': artist }];
  } else if (title) {
    queries = [{ 'Album Title': title }];
  } else {
    return { error: { status: 400, body: { error: 'Missing cat or title' } } };
  }

  let rawData, actualTotal;
  if (usePostgresMetadata()) {
    const result = await pgFind(queries, { limit });
    rawData = result.data;
    actualTotal = result.foundCount;
  } else {
    const payload = { query: queries, limit, offset: 1 };
    const r = await fmPost(`/layouts/${encodeURIComponent(FM_LAYOUT)}/_find`, payload);
    const json = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = json?.messages?.[0]?.message || 'FM error';
      const code = json?.messages?.[0]?.code;
      const httpStatus = fmErrorToHttpStatus(code, r.status);
      return { error: { status: httpStatus, body: { error: 'Album lookup failed', status: httpStatus, detail: safeDetail(`${msg} (FM ${code})`) } } };
    }
    rawData = json?.response?.data || [];
    actualTotal = json?.response?.dataInfo?.foundCount ?? rawData.length;
  }

  // Album and artist pages obey the same rule as search and Maddie (Ian,
  // 2026-10-01): no ISRC / UPC / cover → not shown. They checked audio only,
  // so an artist page listed songs that search (and Maddie) rightly hid —
  // Josiah Hadebe showed 7 songs there and 2 everywhere else.
  const data = rawData.filter(d => recordIsVisible(d.fieldData || {}) && hasValidAudio(d.fieldData || {}));

  const response = {
    ok: true,
    items: data.map((d) => ({ recordId: d.recordId, modId: d.modId, fields: d.fieldData || {} })),
    total: actualTotal,
    offset: 0,
    limit
  };

  // Nothing found → the short, never-extended memory (cache.js albumMissCache), so an album
  // added today shows up minutes after the catalogue copy has it, not an hour after the last ask.
  if (response.items.length) albumCache.set(cacheKey, response);
  else albumMissCache.set(cacheKey, response);
  return { response, cached: false };
}

export default router;
