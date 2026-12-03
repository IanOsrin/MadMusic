// Ian, 2026-12-03: genres amended in FileMaker showed on the test site but not live.
// Live kept a 24 h copy of the list made before the nightly sync; the test site read only the
// first 10,000 songs. Static guards on routes/catalog/genres.js.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const src = readFileSync(resolve(process.cwd(), 'routes/catalog/genres.js'), 'utf8');

describe('genre list', () => {
  it('live (Postgres) keeps the list for an hour, not a day', () => {
    expect(src).toMatch(/usePostgresMetadata\(\) \? 60 \* 60 \* 1000 : 24 \* 60 \* 60 \* 1000/);
  });

  it('the FileMaker scan reads the whole catalogue, a few pages at a time', () => {
    expect(src).not.toMatch(/MAX_PAGES\s*=\s*20\b/);
    expect(src).toMatch(/const CONCURRENCY = \d+;/);
    expect(src).toMatch(/offsets\.slice\(i, i \+ CONCURRENCY\)/);
  });

  it('a genre counts only when a song with it can be seen and played', () => {
    expect(src).toMatch(/recordIsVisible\(f\) && hasValidAudio\(f\)/);
  });
});
