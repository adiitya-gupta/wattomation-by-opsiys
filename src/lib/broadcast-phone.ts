/**
 * Phone cleaning, E.164 normalization, and non-WhatsApp carrier filtering
 * for bulk WhatsApp imports.
 *
 * Pure module (safe in both browser client components and Node/Vitest).
 */

export type PhoneInvalidReason =
  | 'empty'
  | 'missing_country_code'
  | 'invalid_length'
  | 'invalid_format'
  | 'uae_landline'
  | 'uae_service'
  | 'india_landline'
  | 'india_service';

export interface CleanPhoneOptions {
  /**
   * Default calling code (e.g. "971" or "91", with or without "+") applied
   * when a row contains a local/national number without an international prefix.
   * When omitted/empty, numbers without "+" or "00" are rejected.
   */
  defaultCountryCode?: string;
  /**
   * When true, flagged non-WhatsApp numbers (UAE/India landlines and service
   * numbers) are still excluded from `valid` unless overridden cleanly by UI.
   */
  allowLandlines?: boolean;
}

export interface CleanPhoneResult {
  raw: string;
  /** Validated E.164 string with leading `+` when usable, or best-effort normalized candidate. */
  normalized: string;
  /** True when the number is E.164-valid AND not excluded as a landline/service number. */
  usable: boolean;
  /** True specifically when excluded because it is a landline / toll-free / service number. */
  excludedAsNonWhatsApp: boolean;
  /** Machine-readable exclusion/error code when `usable === false`. */
  reasonCode?: PhoneInvalidReason;
  /** Human-readable explanation for UI display and CSV error export. */
  reason?: string;
}

const E164_REGEX = /^\+[1-9]\d{7,14}$/;

/** UAE fixed-line geographic area prefixes (+971 2, 3, 4, 6, 7, 9). */
const UAE_LANDLINE_REGEX = /^\+971[234679]/;

/** UAE toll-free / shared-cost prefixes (+971 800, +971 600). */
const UAE_SERVICE_REGEX = /^\+971(?:800|600)/;

/** Indian toll-free / telemarketer prefixes (+91 1800, 1860, 140). */
const INDIA_SERVICE_REGEX = /^\+91(?:1800|1860|140)/;

/**
 * Indian city STD codes that start with digits 7-8 and could collide with
 * 10-digit mobile prefixes when formatted as a landline with explicit group
 * punctuation (e.g. "080-23456789", "+91 80 23456789", "(079) 26543210").
 */
const INDIA_AMBIGUOUS_STD_GROUPED_REGEX =
  /^(?:\+?91[\s\-.)(]*|0)(?:80|79|712)[\s\-.)]+[2-6]\d{5,8}$/;

/**
 * Normalize a default country code setting (e.g. "+971", "00971", " 91 ")
 * to bare digits (e.g. "971", "91"), or "" when unset/invalid.
 */
export function normalizeCountryCode(raw?: string | null): string {
  if (!raw) return '';
  let digits = raw.trim().replace(/^00/, '').replace(/\D/g, '');
  digits = digits.replace(/^0+/, '');
  return /^[1-9]\d{0,3}$/.test(digits) ? digits : '';
}

/**
 * Strip WhatsApp-unfriendly characters from a raw spreadsheet phone string:
 * Unicode invisible/directional marks, whitespace, dashes, brackets, dots,
 * and spreadsheet `tel:` / `p:` prefixes.
 */
function sanitizeRawPhoneString(raw: string): string {
  return raw
    .replace(/[\u200B-\u200F\u202A-\u202E\uFEFF]/g, '')
    .replace(/^tel:/i, '')
    .trim();
}

/**
 * Check whether an E.164 phone number is a landline or toll-free/service number
 * that cannot receive WhatsApp messages.
 */
export function classifyNonWhatsAppPhone(
  e164: string,
  rawInput = '',
): { reasonCode: PhoneInvalidReason; reason: string } | null {
  // UAE (+971)
  if (e164.startsWith('+971')) {
    if (UAE_SERVICE_REGEX.test(e164)) {
      return {
        reasonCode: 'uae_service',
        reason: 'UAE toll-free/service number (+971 800/600) cannot receive WhatsApp',
      };
    }
    if (UAE_LANDLINE_REGEX.test(e164)) {
      return {
        reasonCode: 'uae_landline',
        reason: 'UAE landline (+971 2/3/4/6/7/9) cannot receive WhatsApp',
      };
    }
    return null;
  }

  // India (+91)
  if (e164.startsWith('+91')) {
    if (INDIA_SERVICE_REGEX.test(e164)) {
      return {
        reasonCode: 'india_service',
        reason: 'Indian toll-free/service number (+91 1800/1860/140) cannot receive WhatsApp',
      };
    }
    const national = e164.slice(3);
    // Indian mobile allocations are strictly 10 digits starting with 6-9.
    // Anything starting with 1-5 (e.g. 11 Delhi, 22 Mumbai, 33 Kolkata, 44 Chennai, 40 Hyd)
    // or non-10-digit national lengths is a fixed-line / STD number.
    if (national.length !== 10 || /^[0-5]/.test(national)) {
      return {
        reasonCode: 'india_landline',
        reason: 'Indian landline / non-mobile number cannot receive WhatsApp',
      };
    }
    // Check explicit STD landline formatting for 080/079/0712 (e.g. 080-23456789)
    const strippedFormatting = sanitizeRawPhoneString(rawInput);
    if (INDIA_AMBIGUOUS_STD_GROUPED_REGEX.test(strippedFormatting)) {
      return {
        reasonCode: 'india_landline',
        reason: 'Indian STD landline number cannot receive WhatsApp',
      };
    }
    return null;
  }

  return null;
}

/**
 * Determine whether bare digits (with no leading `+` or `00` and no leading `0`)
 * already include the configured `defaultCountryCode`.
 */
function hasExplicitCountryPrefix(digits: string, cc: string): boolean {
  if (!cc || !digits.startsWith(cc)) return false;

  if (cc === '971') {
    // Full UAE without `+`: 971 + 9 digits (mobile: 12 digits) or 971 + 8 digits (landline: 11 digits)
    // or 971 + 800/600 service (9-12 digits). Local mobile/landline numbers never start with 971.
    return digits.length >= 9 && digits.length <= 12;
  }

  if (cc === '91') {
    // Full India without `+`: 91 + 10 digits = 12 digits, or 91 + 1800... (12-13 digits).
    // A 10-digit Indian mobile starting with `91` (e.g. 9123456789) is only 10 digits -> needs +91!
    return digits.length >= 12 && digits.length <= 13;
  }

  // Generic heuristic: only assume CC is already embedded if digits are strictly longer than 10
  return digits.length >= cc.length + 8 && digits.length > 10;
}

/**
 * Clean, normalize to E.164, and flag non-WhatsApp UAE/India numbers.
 */
export function cleanBroadcastPhone(
  raw: string,
  options: CleanPhoneOptions = {},
): CleanPhoneResult {
  const original = typeof raw === 'string' ? raw : String(raw ?? '');
  const trimmed = sanitizeRawPhoneString(original);

  if (!trimmed) {
    return {
      raw: original,
      normalized: '',
      usable: false,
      excludedAsNonWhatsApp: false,
      reasonCode: 'empty',
      reason: 'Phone number is empty',
    };
  }

  // Keep only digits and check international intent (`+` or `00`).
  const hadPlus = trimmed.startsWith('+');
  const hadDoubleZero = !hadPlus && /^00[\s\-\(\)\d.]/.test(trimmed) || (!hadPlus && /^00\d+/.test(trimmed.replace(/[^\d]/g, '')));
  let digits = trimmed.replace(/\D/g, '');

  if (!digits) {
    return {
      raw: original,
      normalized: '',
      usable: false,
      excludedAsNonWhatsApp: false,
      reasonCode: 'invalid_format',
      reason: 'Phone number contains no digits',
    };
  }

  const defaultCC = normalizeCountryCode(options.defaultCountryCode);
  let candidate = '';

  if (hadPlus) {
    candidate = `+${digits}`;
  } else if (hadDoubleZero) {
    digits = digits.replace(/^00+/, '');
    candidate = `+${digits}`;
  } else if (defaultCC) {
    if (digits.startsWith('0')) {
      // Turn leading trunk 0 into the default country code (e.g. 050... -> +97150..., 098... -> +9198...)
      const withoutTrunkZero = digits.replace(/^0+/, '');
      candidate = `+${defaultCC}${withoutTrunkZero}`;
    } else if (hasExplicitCountryPrefix(digits, defaultCC)) {
      candidate = `+${digits}`;
    } else {
      candidate = `+${defaultCC}${digits}`;
    }
  } else {
    return {
      raw: original,
      normalized: digits,
      usable: false,
      excludedAsNonWhatsApp: false,
      reasonCode: 'missing_country_code',
      reason: 'Missing country code (expected + or 00 prefix, or configure a default country code)',
    };
  }

  // Handle mistaken trunk zero immediately after explicit country code in international form
  // e.g. +971 050 123 4567 -> +971501234567, +91 09876543210 -> +919876543210
  if (/^\+(971|91)0\d{7,}$/.test(candidate)) {
    candidate = candidate.replace(/^\+(971|91)0+/, '+$1');
  }

  if (!E164_REGEX.test(candidate)) {
    const digitCount = candidate.replace(/\D/g, '').length;
    const isLengthIssue = digitCount < 8 || digitCount > 15;
    return {
      raw: original,
      normalized: candidate,
      usable: false,
      excludedAsNonWhatsApp: false,
      reasonCode: isLengthIssue ? 'invalid_length' : 'invalid_format',
      reason: isLengthIssue
        ? `Invalid E.164 length (${digitCount} digits; expected 8-15)`
        : 'Invalid phone number format',
    };
  }

  const nonWhatsApp = classifyNonWhatsAppPhone(candidate, original);
  if (nonWhatsApp && !options.allowLandlines) {
    return {
      raw: original,
      normalized: candidate,
      usable: false,
      excludedAsNonWhatsApp: true,
      reasonCode: nonWhatsApp.reasonCode,
      reason: nonWhatsApp.reason,
    };
  }

  return {
    raw: original,
    normalized: candidate,
    usable: true,
    excludedAsNonWhatsApp: Boolean(nonWhatsApp),
    reasonCode: nonWhatsApp?.reasonCode,
    reason: nonWhatsApp?.reason,
  };
}
