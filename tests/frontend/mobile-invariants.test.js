// Enforces the mobile.html invariants documented in CLAUDE.md, so a future
// agent that trips one fails CI instead of shipping a silent bug. These are
// static source scans (no backend) — they encode the landmines that the visual
// net cannot catch.

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
// The mobile app's JS was externalized from an inline <script> in mobile.html
// into the public/js/mobile/ module graph (main.js + fetch-interceptor.js). Scan
// markup + every mobile module so these source checks hold wherever the code
// lives (markup stays in mobile.html; functions live in the modules).
const mobileHtml = readFileSync(join(root, 'public', 'mobile.html'), 'utf8');
const mobileDir = join(root, 'public', 'js', 'mobile');
const mobileJs = readdirSync(mobileDir)
  .filter((f) => f.endsWith('.js'))
  .map((f) => readFileSync(join(mobileDir, f), 'utf8'))
  .join('\n');
const mobile = mobileHtml + '\n' + mobileJs;
const helpers = readFileSync(join(root, 'public', 'js', 'helpers.js'), 'utf8');

// Brace-matched extraction of `function NAME(...) {...}` (handles default-param
// object literals via paren-then-brace matching).
function extractFn(src, name) {
  const m = new RegExp(`function\\s+${name}\\s*\\(`).exec(src);
  if (!m) return null;
  let p = src.indexOf('(', m.index), pd = 0, q = p;
  for (; q < src.length; q++) { const c = src[q]; if (c === '(') pd++; else if (c === ')') { pd--; if (pd === 0) { q++; break; } } }
  let b = src.indexOf('{', q), bd = 0, k = b;
  for (; k < src.length; k++) { const c = src[k]; if (c === '{') bd++; else if (c === '}') { bd--; if (bd === 0) { k++; break; } } }
  return src.slice(m.index, k);
}

const lines = (src) => src.split('\n').map((l, i) => ({ n: i + 1, l }));

describe('mobile invariant: album grouping keys use getAlbumArtist (not track-first getArtistField)', () => {
  // Using getArtistField (track-first) in an album|||artist grouping key splits a
  // compilation into one card per track artist. (CLAUDE.md invariant #1.)
  it('no album-key (|||) line calls getArtistField, in mobile.html or helpers.js', () => {
    for (const [file, src] of [['mobile.html', mobile], ['helpers.js', helpers]]) {
      const offenders = lines(src).filter(({ l }) => l.includes('|||') && /\bgetArtistField\s*\(/.test(l));
      expect(offenders.map((o) => `${file}:${o.n}`), 'grouping key uses track-first getArtistField').toEqual([]);
    }
  });

  it('no albumArtist variable is assigned from getArtistField in mobile.html', () => {
    const offenders = lines(mobile).filter(({ l }) => /albumArtist\s*[:=]\s*getArtistField\s*\(/.test(l));
    expect(offenders.map((o) => `mobile.html:${o.n}`), 'albumArtist must come from getAlbumArtist').toEqual([]);
  });

  it('helpers.js groupByAlbum keys on getAlbumArtist', () => {
    const body = extractFn(helpers, 'groupByAlbum');
    expect(body, 'groupByAlbum exists').toBeTruthy();
    expect(body).toMatch(/getAlbumArtist\s*\(/);
  });
});

describe('mobile invariant: shared utilities delegate to window.MADHelpers (no re-grown local copies)', () => {
  // A re-implemented local copy drifts from canonical and reintroduces bugs like
  // the 5-field hasValidAudio that hid playable tracks. (CLAUDE.md.)
  const DELEGATED = [
    'getFieldValue', 'getTitleField', 'getAlbumField', 'getGenreField',
    'getArtistField', 'getAlbumArtist', 'hasValidAudio',
  ];

  for (const name of DELEGATED) {
    it(`mobile.html ${name}() is a delegation to window.MADHelpers.${name}`, () => {
      const body = extractFn(mobile, name);
      expect(body, `${name} is defined in mobile.html`).toBeTruthy();
      expect(body, `${name} must delegate to window.MADHelpers.${name}, not re-implement it`)
        .toMatch(new RegExp(`window\\.MADHelpers\\.${name}\\b`));
    });
  }
});

describe('mobile invariant: the access gate offers the 7-day free trial', () => {
  // The trial is the mobile acquisition path (2026-07-03 urgent fix): both the
  // no-token gate (main.js empty state) and the Profile tab must offer it, and
  // it must hit the same endpoint the desktop gate uses.
  it('the no-token empty state includes a Start 7-Day Free Trial button', () => {
    const mainJs = readFileSync(join(mobileDir, 'main.js'), 'utf8');
    expect(mainJs).toMatch(/Access Token Required[\s\S]*startTrial\(\)/);
    expect(mainJs).toMatch(/Start 7-Day Free Trial/);
  });

  it('the Profile tab has the trial button and main.js wires + exposes startTrial', () => {
    expect(mobileHtml).toMatch(/id="trial-btn"/);
    const mainJs = readFileSync(join(mobileDir, 'main.js'), 'utf8');
    expect(mainJs).toMatch(/getElementById\('trial-btn'\)/);
    expect(mainJs, 'startTrial must be window-exposed for inline onclick').toMatch(/Object\.assign\(window,[\s\S]*startTrial/);
  });

  it('startTrial posts to /api/payments/trial and stores the token under mass_access_token', () => {
    const authJs = readFileSync(join(mobileDir, 'auth.js'), 'utf8');
    const body = extractFn(authJs, 'startTrial');
    expect(body, 'startTrial exists in auth.js').toBeTruthy();
    expect(body).toMatch(/\/api\/payments\/trial/);
    expect(body).toMatch(/mass_access_token/);
  });
});

describe('mobile invariant: guest preview mode never leaks a full stream', () => {
  // Guest playback must route through the server-clipped /api/preview/:recordId
  // endpoint. If the guest branch in playTrack disappears (or falls through to
  // the /api/container resolution), token-less visitors get FULL tracks.
  it('playTrack has a window.__GUEST branch that uses /api/preview/ and never /api/container', () => {
    const playerJs = readFileSync(join(mobileDir, 'player.js'), 'utf8');
    const body = extractFn(playerJs, 'playTrack');
    expect(body, 'playTrack exists in player.js').toBeTruthy();
    expect(body, 'guest branch missing').toMatch(/window\.__GUEST\b/);
    expect(body).toMatch(/\/api\/preview\//);
    // The container resolution must sit in the NON-guest branch: the guest
    // branch must return/assign before any /api/container use.
    const guestIdx = body.indexOf('window.__GUEST');
    const containerIdx = body.indexOf('/api/container');
    expect(guestIdx, 'guest check must come before container resolution').toBeLessThan(containerIdx);
  });

  // The clipped preview keeps the FULL track's header, so audio.duration
  // lies for guests. updateProgress must fill the bar against the capped
  // preview length and label the total honestly ("0:30 of 6:08").
  it('updateProgress caps the guest bar at the preview length and labels "of full"', () => {
    const playerJs = readFileSync(join(mobileDir, 'player.js'), 'utf8');
    const body = extractFn(playerJs, 'updateProgress');
    expect(body, 'updateProgress exists').toBeTruthy();
    expect(body).toMatch(/window\.__GUEST && total > GUEST_PREVIEW_SECS/);
    expect(body).toMatch(/isPreview \? GUEST_PREVIEW_SECS : total/);
    expect(body).toMatch(/of \$\{formatTime\(total\)\}/);
  });

  it('main.js boots guest mode only behind window.__GUEST_PREVIEW', () => {
    const mainJs = readFileSync(join(mobileDir, 'main.js'), 'utf8');
    expect(mainJs).toMatch(/window\.__GUEST_PREVIEW === true/);
    expect(mainJs, 'guest boot must call enterGuestMode').toMatch(/enterGuestMode\(\)/);
  });

  it('the 30 s client stop exists in the timeupdate listener', () => {
    const mainJs = readFileSync(join(mobileDir, 'main.js'), 'utf8');
    expect(mainJs).toMatch(/window\.__GUEST && elements\.audio\.currentTime >= 30/);
  });

  it('the ringtone button is suppressed for guests (it carries the audio src URL)', () => {
    const fnBody = extractFn(mobileHtml, 'updateRingtoneBtn');
    expect(fnBody, 'updateRingtoneBtn exists in mobile.html').toBeTruthy();
    expect(fnBody).toMatch(/window\.__GUEST/);
  });

  it('auth.js paywall sheet is dismissible and offers trial + buy + token', () => {
    const authJs = readFileSync(join(mobileDir, 'auth.js'), 'utf8');
    expect(authJs).toMatch(/guest-paywall-close/);
    expect(authJs).toMatch(/guest-paywall-trial/);
    expect(authJs).toMatch(/guest-paywall-buy/);
    expect(authJs).toMatch(/guest-paywall-token/);
  });
});

describe('mobile invariant: album playback keeps skips inside the album (2026-07-29)', () => {
  // Discover tiles once queued the WHOLE feed as playlistContext, so the
  // player's next/prev wandered across albums. The queue for an album play
  // must be the album's tracks.
  it('rails-discover never sets the feed as the playlist context', () => {
    const src = readFileSync(join(mobileDir, 'rails-discover.js'), 'utf8');
    expect(src, 'discover onPlay must queue the album, not state.discoverFeed')
      .not.toMatch(/playlistContext\s*=\s*\{\s*tracks:\s*feed/);
  });

  it('prev/next/ended all step the queue through the shared stepQueue()', () => {
    const mainJs = readFileSync(join(mobileDir, 'main.js'), 'utf8');
    expect(mainJs).toMatch(/'prev-btn'\)\.addEventListener\('click', \(\) => stepQueue\(-1\)\)/);
    expect(mainJs).toMatch(/'next-btn'\)\.addEventListener\('click', \(\) => stepQueue\(1\)\)/);
    const playerJs = readFileSync(join(mobileDir, 'player.js'), 'utf8');
    expect(playerJs).toMatch(/export function stepQueue/);
  });

  it('the mini player bar and the modal queue exist in the markup', () => {
    expect(mobileHtml).toMatch(/id="mini-play-pause"/);
    expect(mobileHtml).toMatch(/id="mini-next"/);
    expect(mobileHtml).toMatch(/id="player-queue"/);
    expect(mobileHtml).toMatch(/id="mini-progress-fill"/);
  });

  // The album / artist / playlist sheets covered the mini player, so it "disappeared" whenever an
  // album was opened (e.g. from search) — 2026-10-05. It must sit above the sheet layer and
  // below Now Playing.
  it('the mini player sits above the sheets and below Now Playing', () => {
    const css = readFileSync(join(root, 'public', 'css', 'mobile.css'), 'utf8');
    const z = (sel) => {
      const m = new RegExp(`^\\s*${sel.replace(/[.#]/g, '\\$&')}\\s*\\{[^}]*?z-index:\\s*(\\d+)`, 'm').exec(css);
      return m ? Number(m[1]) : NaN;
    };
    expect(z('#floating-player')).toBeGreaterThan(z('.modal-overlay'));
    expect(z('#floating-player')).toBeLessThan(z('#player-modal'));
  });

  // Every rail adapts its API rows into playTrack's {recordId, fields} shape.
  // Omitting recordId is silent for a subscriber (the S3_URL branch still
  // plays) and fatal for a guest (playTrack refuses without one), so it hides
  // behind exactly the account everyone tests with. rails-g100.js dropped it
  // and no guest could preview a MAD About or Themes track until 2026-09-04.
  it('every mobile track normaliser carries a recordId alongside fields', () => {
    const offenders = [];
    for (const file of readdirSync(mobileDir).filter(f => f.endsWith('.js'))) {
      const src = readFileSync(join(mobileDir, file), 'utf8');
      let i = src.indexOf('fields: {');
      while (i !== -1) {
        // recordId belongs in the same object literal, so it sits just before
        // the `fields:` key — a short lookback, not a whole-file search.
        if (!src.slice(Math.max(0, i - 220), i).includes('recordId')) {
          offenders.push(`${file}:${src.slice(0, i).split('\n').length}`);
        }
        i = src.indexOf('fields: {', i + 1);
      }
    }
    expect(offenders).toEqual([]);
  });
});

// The New Releases feed carries one song per album: opening the feed's album as it stands
// shows a one-song album (Ian, 2026-11-09).
describe('New Releases opens the whole album', () => {
  const read = (f) => readFileSync(join(mobileDir, f), 'utf8');
  it('tiles open through openWholeAlbum', () => {
    expect(read('rails-newreleases.js')).toMatch(/renderAlbumTileGrid\([^\n]*onOpen:\s*openWholeAlbum/);
  });
  it('banner slides built from the feed do too', () => {
    const fn = extractFn(read('hero.js'), 'albumSlides');
    expect(fn).toMatch(/onTap:\s*\(\)\s*=>\s*openWholeAlbum\(a\)/);
  });
  it('openWholeAlbum loads the full album, not the songs it was handed', () => {
    expect(read('cards.js')).toMatch(/function openWholeAlbum[\s\S]{0,160}fetchFullAlbum\(album\)/);
  });
});

// Banner → song plays → the rest of ITS album plays in order, not other music (Ian,
// 2026-11-20). The song lookup names the album; both apps queue that album.
describe('a banner song plays on through its own album', () => {
  const read = (f) => readFileSync(join(mobileDir, f), 'utf8');
  const appHtml = readFileSync(join(root, 'public', 'app.html'), 'utf8');
  const stream = readFileSync(join(root, 'routes', 'stream.js'), 'utf8');
  it('the song lookup returns its catalogue number (fresh and cached)', () => {
    expect(stream).toMatch(/const catalogue\s*=\s*getFieldValue\('Reference Catalogue Number'\)/);
    expect(stream).toMatch(/catalogue: cached\.catalogue/);
    expect(stream).toMatch(/res\.json\([\s\S]{0,200}catalogue, albumTitle, albumArtist/);
  });
  it('phone: the track banner plays inside its album, with Now Playing open', () => {
    expect(extractFn(read('hero.js'), 'editorialAction')).toMatch(/playSongInAlbum\(track, d\.album \|\| it\.title \|\| 'Featured'\)/);
    // The banner song shows its OWN artist and album (it.track from the banner list), not
    // "Unknown Artist / Unknown Album" (Ian, 2026-11-27).
    const act = extractFn(read('hero.js'), 'editorialAction');
    expect(act).toMatch(/const d = it\.track \|\| \{\}/);
    expect(act).toMatch(/'Album Title': d\.album/);
    expect(act).toMatch(/'Reference Catalogue Number': d\.catalogue/);
    expect(readFileSync(join(root, 'routes', 'featured-editorial.js'), 'utf8')).toMatch(/item\.track = \{ title: m\.title, artist: m\.artist, album: m\.album/);
    const q = extractFn(read('cards.js'), 'queueTrackAlbum');
    expect(q).toMatch(/\/api\/track\/' \+ encodeURIComponent\(track\.recordId\) \+ '\/container'/);
    expect(q).toMatch(/currentIndex: idx/);
    expect(q).toMatch(/state\.currentTrack !== track/);   // never hijack a song the listener moved on to
  });
  it('desktop: the track banner plays from its row on the album page', () => {
    expect(appHtml).toMatch(/d\.catalogue && await playOnAlbumPage\(d\.catalogue, d\.albumTitle, d\.albumArtist, id\)/);
    expect(extractFn(appHtml, 'playOnAlbumPage')).toMatch(/openAlbumByCatalogue[\s\S]*row\.click\(\)/);
  });
});

// Ian, 2026-11-20: "allow 10 hero banners up from the 6 now" — desktop, phone and the server cap.
describe('up to 10 hero banners', () => {
  it('desktop, phone and the server all allow 10', () => {
    expect(readFileSync(join(root, 'public', 'app.html'), 'utf8')).toMatch(/var DWELL_MS = 6500, MAX_SLIDES = 10;/);
    expect(readFileSync(join(mobileDir, 'hero.js'), 'utf8')).toMatch(/const DWELL_MS = 6500, MAX_SLIDES = 10;/);
    expect(readFileSync(join(root, 'routes', 'featured-editorial.js'), 'utf8')).toMatch(/Math\.min\(10, Number\.parseInt\(req\.query\.limit, 10\) \|\| 10\)/);
  });
});

// Ian, 2026-11-20: "when I click to start a song from the front page it must follow the rule that
// what is playing must be displayed". On the phone a home-screen song plays inside its album and
// Now Playing opens on it.
describe('phone: a song started from the home screen is shown in Now Playing, inside its album', () => {
  const read = (f) => readFileSync(join(mobileDir, f), 'utf8');
  it('playSongInAlbum plays, opens Now Playing and queues the album', () => {
    const fn = extractFn(read('cards.js'), 'playSongInAlbum');
    expect(fn).toMatch(/playTrack\(track\);/);
    expect(fn).toMatch(/elements\.floatingPlayer\.click\(\)/);
    expect(fn).toMatch(/queueTrackAlbum\(track\)/);
  });
  it('the album lookup never searches by the "Unknown Album" placeholder', () => {
    expect(extractFn(read('cards.js'), 'queueTrackAlbum')).not.toMatch(/getAlbumField/);
  });
  it('Global Favourites and Pick up where you left off use it', () => {
    expect(read('rails-globalfav.js')).toMatch(/playSongInAlbum\(items\[i\]\);/);
    expect(read('continue.js')).toMatch(/playSongInAlbum\(track\);\s*\n\s*resumeAt\(row\);/);
  });
});

// A curated playlist shared from the desktop share icon (/?pl=<name>) is mostly opened on a
// phone (WhatsApp). The server names it in __SHARE_PLAYLIST; the phone must open its sheet.
describe('phone: a shared curated-playlist link opens the playlist (2026-11-27)', () => {
  it('handleShareDeepLink opens __SHARE_PLAYLIST through the same sheet a cover tap opens', () => {
    const at = mobileJs.indexOf('async function handleShareDeepLink()');
    const body = mobileJs.slice(at, at + 900);
    expect(body).toMatch(/window\.__SHARE_PLAYLIST/);
    expect(body).toMatch(/showG100PlaylistTracks\(sp\.name\)/);
  });

  it('the first-visit welcome screen steps aside for shared album and playlist links, as for songs', () => {
    expect(mobileJs).toMatch(/\['t', 'al', 'pl', /);
  });
});

// The share icon on desktop covers needs a mouse; on the phone an album and a curated
// playlist each carry a Share button that hands the same links to the phone's share sheet.
describe('phone: albums and curated playlists can be shared (2026-11-27)', () => {
  it('one share helper: store-app sheet, then the browser sheet, then copy the link', () => {
    const at = mobileJs.indexOf('export async function shareLink(');
    const body = mobileJs.slice(at, at + 900);
    expect(body).toMatch(/cap\.Plugins\.Share\.share\(/);
    expect(body).toMatch(/navigator\.share\(/);
    expect(body).toMatch(/clipboard\.writeText\(url\)/);
  });

  it('the album page shares /?al=…&ar=… and only for a real album', () => {
    expect(mobileJs).toMatch(/const shareable = kind === 'ALBUM' && count > 0/);
    expect(mobileJs).toMatch(/new URLSearchParams\(\{ al: album\.title/);
  });

  it('the curated playlist sheet shares /?pl=<name>', () => {
    expect(mobileJs).toMatch(/data-share-playlist/);
    expect(mobileJs).toMatch(/new URLSearchParams\(\{ pl: playlistName \}\)/);
  });
});

// Ian (2026-12-03): the Gallo G100 Festival QR lands on the G100 page — /?tab=g100 from the pass page.
describe('an event QR can land on the G100 page (2026-12-03)', () => {
  const main = readFileSync(join(mobileDir, 'main.js'), 'utf8');
  const welcome = readFileSync(join(mobileDir, 'welcome.js'), 'utf8');
  const app = readFileSync(join(root, 'public', 'app.html'), 'utf8');
  it('the phone opens G100 for ?tab=g100, and nothing else that link names', () => {
    expect(main).toMatch(/tab = p\.get\('tab'\) === 'g100' \? 'g100' : ''/);
    expect(main).toMatch(/if \(tab\) switchTab\(tab\)/);
    expect(main).toMatch(/else if \(buy && !isNativeApp\(\)\) buyAccess\(\)/);   // a G100 link never opens the plans
    expect(welcome).toMatch(/'code', 'tab'\]/);
  });
  it('the computer opens G100 for ?tab=g100', () => {
    expect(app).toMatch(/if \(linkQs\.get\('tab'\) === 'g100'\) \{\s*lastView = 'g100';/);
    expect(app).toContain('id="view-g100"');
  });
});
