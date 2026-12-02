import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';

// Social share landing: /?t=<recordId> must carry server-rendered OG tags
// (crawlers don't run JS) + a window.__SHARE_TRACK bootstrap for the app.
// trackRecordCache is pre-seeded so no FileMaker call is attempted.
let app;
let FM_LAYOUT;

const RID = '555001';

beforeAll(async () => {
  process.env.GUEST_PREVIEW_ENABLED = 'true'; // og:audio should point at the public preview
  const mod = await import('../../server.js');
  app = mod.app;

  const { trackRecordCache } = await import('../../cache.js');
  ({ FM_LAYOUT } = await import('../../lib/fm-fields.js'));
  trackRecordCache.set(`${FM_LAYOUT}::${RID}`, {
    recordId: RID,
    fieldData: {
      'Track Name': 'Great <Song> & "Quotes"',
      'Track Artist': 'Artist </script> One',
      'Album Title': 'Album Y',
      'Album Catalogue Number': 'CAT123',
      'Artwork_S3_URL': 'https://s3.example.com/artwork/resized/CAT123_800.webp'
    }
  });
});

describe('GET /?t=<recordId> (track share landing)', () => {
  it('injects escaped OG tags with art, title, and the preview as og:audio', async () => {
    const res = await request(app).get(`/?t=${RID}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('og:site_name');
    expect(res.text).toContain('Great &lt;Song&gt; &amp; &quot;Quotes&quot;');
    expect(res.text).toContain('https://s3.example.com/artwork/resized/CAT123_800.webp');
    expect(res.text).toContain(`/api/preview/${RID}`);
    expect(res.text).toContain('music.song');
    // Raw unescaped title must never appear in a meta attribute
    expect(res.text).not.toContain('content="Great <Song>');
  });

  it('inlines a script-safe __SHARE_TRACK bootstrap with the catalogue', async () => {
    const res = await request(app).get(`/?t=${RID}`);
    expect(res.text).toContain('window.__SHARE_TRACK=');
    expect(res.text).toContain('"catalogue":"CAT123"');
    // "</script>" inside field data must be <-escaped or it would
    // terminate the inline script tag (XSS).
    expect(res.text).not.toContain('Artist </script> One');
    expect(res.text).toContain('Artist \\u003c/script> One');
  });

  it('serves the plain app when the record cannot be resolved (never breaks)', async () => {
    const res = await request(app).get('/?t=999999');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('window.__SHARE_TRACK=');
  });

  it('redirects phone user-agents to the mobile app with the deep link intact', async () => {
    const res = await request(app)
      .get(`/?t=${RID}`)
      .set('User-Agent', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148 Safari');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`/mobile?t=${RID}`);
  });

  it('does NOT redirect crawler user-agents (they must read the OG tags here)', async () => {
    const res = await request(app)
      .get(`/?t=${RID}`)
      .set('User-Agent', 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)');
    expect(res.status).toBe(200);
    expect(res.text).toContain('og:site_name');
  });

  it('serves OG tags on /mobile?t= too', async () => {
    const res = await request(app).get(`/mobile?t=${RID}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('og:site_name');
    expect(res.text).toContain('window.__SHARE_TRACK=');
  });

  it('leaves the plain / route untouched (no share OG injection, no bootstrap)', async () => {
    const res = await request(app).get('/');
    expect(res.status).toBe(200);
    // The page carries STATIC OG defaults since the SEO pass (2026-07-30) —
    // what must NOT appear on the plain route is the share-specific injection.
    expect(res.text).not.toContain('music.song');
    expect(res.text).not.toContain('window.__SHARE_TRACK=');
  });
});

// Album share link (2026-11-27): /?al=<album title>&ar=<artist> — the share icon on covers.
// albumCache is pre-seeded (same key GET /api/album uses), so no catalogue read is attempted.
describe('GET /?al=<album>&ar=<artist> (album share landing)', () => {
  const items = [
    { recordId: '777001', fields: { 'Track Name': 'One', 'Album Title': 'Album <Z>', 'Album Artist': 'The Band', 'Reference Catalogue Number': 'CAT  777', 'Artwork_S3_URL': 'https://s3.example.com/artwork/CAT777_800.webp' } },
    { recordId: '777002', fields: { 'Track Name': 'Two', 'Album Title': 'Album <Z>', 'Album Artist': 'The Band', 'Reference Catalogue Number': 'CAT  777' } }
  ];

  beforeAll(async () => {
    const { albumCache, albumMissCache } = await import('../../cache.js');
    albumCache.set('album::Album <Z>:The Band:200', { ok: true, items, total: 2, offset: 0, limit: 200 });
    // A cover that carried a song's artist: the artist lookup misses, the title alone finds it.
    albumMissCache.set('album::Album <Z>:Guest Singer:200', { ok: true, items: [], total: 0, offset: 0, limit: 200 });
    albumCache.set('album::Album <Z>::200', { ok: true, items, total: 2, offset: 0, limit: 200 });
    albumMissCache.set('album::No Such Album::200', { ok: true, items: [], total: 0, offset: 0, limit: 200 });
  });

  it('injects escaped OG tags with the cover and the album title', async () => {
    const res = await request(app).get('/?al=' + encodeURIComponent('Album <Z>') + '&ar=The%20Band');
    expect(res.status).toBe(200);
    expect(res.text).toContain('music.album');
    expect(res.text).toContain('content="Album &lt;Z&gt; — The Band"');
    expect(res.text).toContain('https://s3.example.com/artwork/CAT777_800.webp');
    expect(res.text).not.toContain('og:audio');
  });

  it('tells the page which album to open — catalogue, and no recordId (no one-song taster card)', async () => {
    const res = await request(app).get('/?al=' + encodeURIComponent('Album <Z>') + '&ar=The%20Band');
    const boot = res.text.match(/window\.__SHARE_TRACK=(\{.*?\});<\/script>/)[1];
    expect(boot).toContain('"kind":"album"');
    expect(boot).toContain('"catalogue":"CAT 777"');
    expect(boot).not.toContain('recordId');
  });

  it('falls back to the title alone when the artist does not match', async () => {
    const res = await request(app).get('/?al=' + encodeURIComponent('Album <Z>') + '&ar=Guest%20Singer');
    expect(res.text).toContain('"catalogue":"CAT 777"');
  });

  it('opens an album by catalogue number (/?cat= — an event QR), on a phone in the mobile app; unknown = plain app', async () => {
    const { albumCache, albumMissCache } = await import('../../cache.js');
    albumCache.set('album:CAT 777:::200', { ok: true, items, total: 2, offset: 0, limit: 200 });
    albumMissCache.set('album:CAT 778:::200', { ok: true, items: [], total: 0, offset: 0, limit: 200 });
    for (const page of ['/', '/mobile']) {
      const res = await request(app).get(`${page}?cat=CAT%20777`);
      expect(res.text).toContain('"kind":"album"');
      expect(res.text).toContain('"catalogue":"CAT 777"');
    }
    const phone = await request(app).get('/?cat=CAT%20777').set('User-Agent', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148 Safari');
    expect(phone.status).toBe(302);
    expect(phone.headers.location).toBe('/mobile?cat=CAT+777');
    const notYet = await request(app).get('/?cat=CAT%20778');
    expect(notYet.status).toBe(200);
    expect(notYet.text).not.toContain('window.__SHARE_TRACK=');
  });

  it('works on the phone page too', async () => {
    const res = await request(app).get('/mobile?al=' + encodeURIComponent('Album <Z>') + '&ar=The%20Band');
    expect(res.status).toBe(200);
    expect(res.text).toContain('"kind":"album"');
  });

  it('serves the plain app for an album that is not found (never breaks)', async () => {
    const res = await request(app).get('/?al=No%20Such%20Album');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('window.__SHARE_TRACK=');
  });
});

// Curated playlist share link (2026-11-27): /?pl=<playlist name>. The cached playlist list
// (the one the rails read) is pre-seeded, so no catalogue read is attempted.
describe('GET /?pl=<name> (curated playlist share landing)', () => {
  beforeAll(async () => {
    const { getSwrCacheByName } = await import('../../lib/swr-cache.js');
    getSwrCacheByName('publicPlaylistList').cache.set('list', {
      value: { ok: true, playlists: [
        { name: 'MAD-About-<Test>', trackCount: 12, imageUrl: 'https://s3.example.com/artwork/pl_300.webp', imageUrlFull: 'https://s3.example.com/artwork/pl.jpg' }
      ] },
      storedAt: Date.now()
    });
  });

  it('injects escaped OG tags with the playlist cover and a readable name', async () => {
    const res = await request(app).get('/?pl=' + encodeURIComponent('mad-about-<test>'));
    expect(res.status).toBe(200);
    expect(res.text).toContain('music.playlist');
    expect(res.text).toContain('content="MAD About &lt;Test&gt; — playlist on MAD Music"');
    expect(res.text).toContain('https://s3.example.com/artwork/pl.jpg');
  });

  it('tells the page which playlist to open, script-safe', async () => {
    const res = await request(app).get('/?pl=' + encodeURIComponent('MAD-About-<Test>'));
    expect(res.text).toContain('window.__SHARE_PLAYLIST={"name":"MAD-About-\\u003cTest>"');
    expect(res.text).not.toContain('window.__SHARE_TRACK=');
  });

  it('serves the plain app for a playlist that is not in the list (never breaks)', async () => {
    const res = await request(app).get('/?pl=Nope');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('window.__SHARE_PLAYLIST=');
  });
});
