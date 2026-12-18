// G100 rail order (Ian, 2026-12-18): "Sounds of the Century" first, then the
// rest by catalogue number. The database returns records in no set order, so
// without this the rail shuffled between the test site and live.
import { describe, it, expect } from 'vitest';
import { orderG100 } from '../../routes/catalog/featured.js';

const rec = (title, cat, track = 1) => ({
  recordId: `${cat}-${track}`,
  fieldData: { 'Album Title': title, 'Reference Catalogue Number': cat, 'Track Name': `t${track}` },
});
const albums = (rs) => [...new Set(rs.map((r) => r.fieldData['Album Title']))];

describe('orderG100', () => {
  it('puts Sounds of the Century first, then catalogue order', () => {
    const input = [
      rec('Mbube and Amakwaya', 'G100 003'),
      rec('The First Recordings', 'G100 001'),
      rec('Global African Sounds', 'G100 010'),
      rec('Sounds of the Century', 'G100 100'),
      rec('Marabi, Kwela and Jive', 'G100 002'),
    ];
    expect(albums(orderG100(input))).toEqual([
      'Sounds of the Century',
      'The First Recordings',
      'Marabi, Kwela and Jive',
      'Mbube and Amakwaya',
      'Global African Sounds',
    ]);
  });

  it('keeps it first even when it arrives last', () => {
    const input = [rec('The First Recordings', 'G100 001'), rec('Sounds of the Century', 'G100 100')];
    expect(albums(orderG100(input))[0]).toBe('Sounds of the Century');
  });

  it('keeps each album\'s songs together and in their original order', () => {
    const input = [
      rec('The First Recordings', 'G100 001', 1),
      rec('Sounds of the Century', 'G100 100', 1),
      rec('The First Recordings', 'G100 001', 2),
      rec('Sounds of the Century', 'G100 100', 2),
    ];
    expect(orderG100(input).map((r) => r.recordId)).toEqual(['G100 100-1', 'G100 100-2', 'G100 001-1', 'G100 001-2']);
  });

  it('puts records without a catalogue number last', () => {
    const input = [rec('No Number', ''), rec('The First Recordings', 'G100 001')];
    expect(albums(orderG100(input))).toEqual(['The First Recordings', 'No Number']);
  });
});
