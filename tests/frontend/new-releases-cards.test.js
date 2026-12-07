// Ian, 2026-12-07: "the album display in the [New Releases] rail is showing the last song on the
// album. This should not display at all". The rail's cards are albums: title + album artist only.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const src = readFileSync(resolve(process.cwd(), 'public/js/discovery.js'), 'utf8');

describe('New Releases rail cards', () => {
  it('New Releases asks for album-only cards', () => {
    const nr = src.slice(src.indexOf('function loadNewReleases()'));
    expect(nr.slice(0, 400)).toMatch(/albumOnly:\s*true/);
  });

  it('an album-only card shows the album and its artist, and no song title', () => {
    expect(src).toMatch(/const title\s+= albumOnly \? album : getTitleField\(fields\);/);
    expect(src).toMatch(/\$\{albumOnly\s*\n\s*\? `<div class="trending-title" data-album-text/);
  });
});
