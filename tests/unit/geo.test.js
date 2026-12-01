// Ian, 2026-12-01: "can we limit paystack to africa ips" → "Africa, build it". lib/geo.js tells
// where a visitor is: Cloudflare's CF-IPCountry first, else the address in the RIR country table.
import { describe, it, expect } from 'vitest';
import { countryOfIp, visitorCountry, visitorInAfrica, AFRICA } from '../../lib/geo.js';

describe('visitor country', () => {
  it('finds the country of an address (IPv4, IPv6, IPv4-mapped)', () => {
    expect(countryOfIp('41.0.0.1')).toBe('ZA');
    expect(countryOfIp('8.8.8.8')).toBe('US');
    expect(countryOfIp('81.2.69.142')).toBe('GB');
    expect(countryOfIp('2001:4860:4860::8888')).toBe('US');
    expect(countryOfIp('::ffff:196.25.1.1')).toBe('ZA');
  });

  it('private, local and junk addresses are "unknown", never a guess', () => {
    for (const ip of ['10.0.0.1', '127.0.0.1', '::1', 'junk', '', undefined]) expect(countryOfIp(ip)).toBeNull();
  });

  it("prefers Cloudflare's country, ignoring its unknown (XX) and Tor (T1) markers", () => {
    expect(visitorCountry({ headers: { 'cf-ipcountry': 'ng' }, ip: '8.8.8.8' })).toBe('NG');
    expect(visitorCountry({ headers: { 'cf-ipcountry': 'XX', 'cf-connecting-ip': '41.0.0.1' }, ip: '10.0.0.1' })).toBe('ZA');
    expect(visitorCountry({ headers: { 'cf-ipcountry': 'T1' }, ip: '8.8.8.8' })).toBe('US');
  });

  it('Africa means the whole continent; unknown stays unknown', () => {
    for (const cc of ['ZA', 'NG', 'KE', 'GH', 'EG', 'MA', 'ZW', 'BW']) expect(AFRICA.has(cc)).toBe(true);
    for (const cc of ['US', 'GB', 'DE', 'AU', 'IN']) expect(AFRICA.has(cc)).toBe(false);
    expect(visitorInAfrica({ headers: { 'cf-ipcountry': 'KE' } })).toBe(true);
    expect(visitorInAfrica({ headers: { 'cf-ipcountry': 'US' } })).toBe(false);
    expect(visitorInAfrica({ headers: {}, ip: '127.0.0.1' })).toBeNull();
  });
});
