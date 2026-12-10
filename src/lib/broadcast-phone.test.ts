import { describe, expect, it } from 'vitest';
import { cleanBroadcastPhone, normalizeCountryCode } from './broadcast-phone';

describe('normalizeCountryCode', () => {
  it('strips plus signs, leading zeros, and whitespace', () => {
    expect(normalizeCountryCode('+971')).toBe('971');
    expect(normalizeCountryCode('0091 ')).toBe('91');
    expect(normalizeCountryCode(' 971 ')).toBe('971');
    expect(normalizeCountryCode('')).toBe('');
  });
});

describe('cleanBroadcastPhone — UAE (+971)', () => {
  it('normalizes formatted international and 00-prefixed UAE numbers', () => {
    expect(cleanBroadcastPhone('+971 (50) 123-4567')).toMatchObject({
      usable: true,
      normalized: '+971501234567',
      excludedAsNonWhatsApp: false,
    });
    expect(cleanBroadcastPhone('00971-52-987-6543')).toMatchObject({
      usable: true,
      normalized: '+971529876543',
      excludedAsNonWhatsApp: false,
    });
    expect(cleanBroadcastPhone('+971 055 111 2233')).toMatchObject({
      usable: true,
      normalized: '+971551112233',
    });
  });

  it('adds default country code 971 and converts leading 0 for local UAE mobiles', () => {
    expect(
      cleanBroadcastPhone('050 123 4567', { defaultCountryCode: '971' }),
    ).toMatchObject({
      usable: true,
      normalized: '+971501234567',
    });

    expect(
      cleanBroadcastPhone('541234567', { defaultCountryCode: '+971' }),
    ).toMatchObject({
      usable: true,
      normalized: '+971541234567',
    });

    expect(
      cleanBroadcastPhone('971561234567', { defaultCountryCode: '971' }),
    ).toMatchObject({
      usable: true,
      normalized: '+971561234567',
    });
  });

  it('flags UAE landlines (+9712/+9713/+9714/+9716/+9717/+9719) and excludes them by default', () => {
    const landlinePrefixes = ['2', '3', '4', '6', '7', '9'];
    for (const prefix of landlinePrefixes) {
      const res = cleanBroadcastPhone(`0${prefix} 123 4567`, {
        defaultCountryCode: '971',
      });
      expect(res.usable).toBe(false);
      expect(res.excludedAsNonWhatsApp).toBe(true);
      expect(res.reasonCode).toBe('uae_landline');
      expect(res.normalized).toBe(`+971${prefix}1234567`);
    }
  });

  it('flags UAE 800 and 600 service numbers and excludes them by default', () => {
    for (const service of ['+9718001234', '+971 600 543210', '8001234']) {
      const res = cleanBroadcastPhone(service, { defaultCountryCode: '971' });
      expect(res.usable).toBe(false);
      expect(res.excludedAsNonWhatsApp).toBe(true);
      expect(res.reasonCode).toBe('uae_service');
    }
  });
});

describe('cleanBroadcastPhone — India (+91)', () => {
  it('normalizes local 10-digit, leading-0, and +91 Indian mobile numbers', () => {
    expect(
      cleanBroadcastPhone('98765 43210', { defaultCountryCode: '91' }),
    ).toMatchObject({
      usable: true,
      normalized: '+919876543210',
    });

    expect(
      cleanBroadcastPhone('09123456789', { defaultCountryCode: '91' }),
    ).toMatchObject({
      usable: true,
      normalized: '+919123456789',
    });

    // 10-digit Indian mobile starting with 91 must STILL receive +91!
    expect(
      cleanBroadcastPhone('9123456789', { defaultCountryCode: '91' }),
    ).toMatchObject({
      usable: true,
      normalized: '+919123456789',
    });

    expect(
      cleanBroadcastPhone('0091-98111-22334'),
    ).toMatchObject({
      usable: true,
      normalized: '+919811122334',
    });
  });

  it('flags Indian landlines and toll-free numbers and excludes them by default', () => {
    // Metro STD landlines (011 Delhi, 022 Mumbai, 044 Chennai, 080 grouped)
    for (const raw of ['011-23456789', '+912224567890', '080-23456789', '+91 44 2815 1234']) {
      const res = cleanBroadcastPhone(raw, { defaultCountryCode: '91' });
      expect(res.usable).toBe(false);
      expect(res.excludedAsNonWhatsApp).toBe(true);
      expect(res.reasonCode).toBe('india_landline');
    }

    // Toll-free 1800
    const tollFree = cleanBroadcastPhone('1800-123-4567', {
      defaultCountryCode: '91',
    });
    expect(tollFree.usable).toBe(false);
    expect(tollFree.excludedAsNonWhatsApp).toBe(true);
    expect(tollFree.reasonCode).toBe('india_service');
  });

  it('validates E.164 digit bounds (8-15 digits) and rejects short/long numbers', () => {
    expect(
      cleanBroadcastPhone('+1234567').usable,
    ).toBe(false);
    expect(
      cleanBroadcastPhone('1234', { defaultCountryCode: '971' }).usable,
    ).toBe(false);
    expect(
      cleanBroadcastPhone('+1234567890123456').usable,
    ).toBe(false);
  });
});
