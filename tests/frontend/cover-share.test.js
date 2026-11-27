// Static guards for the share icon on covers (client, 2026-11-27): hovering an album cover
// shows a share icon that opens the existing share pop-up with the album's link.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const appHtml = readFileSync(join(root, 'public', 'app.html'), 'utf8');
const appCss = readFileSync(join(root, 'public', 'css', 'app.css'), 'utf8');
const js = readFileSync(join(root, 'public', 'js', 'cover-share.js'), 'utf8');

describe('share icon on covers', () => {
  it('desktop page loads the module', () => {
    expect(appHtml).toMatch(/<script src="\/js\/cover-share\.js\?v=\d+"><\/script>/);
  });

  it('shares through the existing pop-up, with the album share link', () => {
    expect(js).toMatch(/window\.MADShare\.share\(/);
    expect(js).toMatch(/'\/\?al=' \+ encodeURIComponent\(album\.title\)/);
    expect(js).toMatch(/'&ar=' \+ encodeURIComponent\(album\.artist\)/);
  });

  it('songs share the song link and curated playlists share /?pl=<name>', () => {
    expect(js).toMatch(/'\/\?t=' \+ encodeURIComponent\(id\)/);
    expect(js).toMatch(/'\/\?pl=' \+ encodeURIComponent\(name\)/);
    expect(js).toMatch(/\.g100-playlist-card\[data-name\]/);
    // New Releases cards carry a record id but are albums — they must not share as songs.
    expect(js).toMatch(/card\.closest\('\.nr-grid'\)/);
  });

  it('a shared playlist link opens the playlist page through the one shared opener', () => {
    expect(js).toMatch(/window\.__SHARE_PLAYLIST/);
    expect(js).toMatch(/window\.openPublicPlaylist\(sp\.name\)/);
    expect(appHtml).toMatch(/window\.openPublicPlaylist = openPublicPlaylist/);
  });

  it('the album page has its own Share button, sharing the album it shows', () => {
    expect(appHtml).toMatch(/id="shareAlbumBtn"/);
    expect(js).toMatch(/closest\('#shareAlbumBtn'\)/);
    expect(js).toMatch(/getElementById\('playlistDetailTitle'\)/);
  });

  it('a click on the icon never opens or plays the album (capture phase, fully stopped)', () => {
    expect(js).toMatch(/stopImmediatePropagation\(\)/);
    expect(js).toMatch(/addEventListener\('click', onActivate, true\)/);
  });

  it('the icon is hidden until its cover is hovered', () => {
    expect(appCss).toMatch(/\.cover-share-btn\{[^}]*opacity:0/);
    expect(appCss).toMatch(/\.cover-share-host:hover > \.cover-share-btn[^{]*\{opacity:1/);
  });
});
