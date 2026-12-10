/**
 * Safe sending defaults, consecutive failure circuit-breaker, fixable-failure
 * classification, and results CSV builder for bulk WhatsApp campaigns.
 *
 * Pure module (safe in browser client components and Vitest Node tests).
 */

export const DEFAULT_DAILY_SEND_LIMIT = 15;
export const DEFAULT_MIN_DELAY_SECONDS = 20;
export const DEFAULT_MAX_DELAY_SECONDS = 40;
export const CONSECUTIVE_FAILURE_STOP_LIMIT = 3;

export interface SafeSendConfig {
  dailyLimit: number;
  minDelaySeconds: number;
  maxDelaySeconds: number;
  stopAfterConsecutiveFailures: number;
}

export const DEFAULT_SAFE_SEND_CONFIG: SafeSendConfig = {
  dailyLimit: DEFAULT_DAILY_SEND_LIMIT,
  minDelaySeconds: DEFAULT_MIN_DELAY_SECONDS,
  maxDelaySeconds: DEFAULT_MAX_DELAY_SECONDS,
  stopAfterConsecutiveFailures: CONSECUTIVE_FAILURE_STOP_LIMIT,
};

/**
 * Compute a random delay in milliseconds between `minSeconds` and `maxSeconds`
 * (defaults to 20–40 seconds) to stay safely under Meta spam triggers.
 */
export function getRandomSendDelayMs(
  minSeconds = DEFAULT_MIN_DELAY_SECONDS,
  maxSeconds = DEFAULT_MAX_DELAY_SECONDS,
  rng: () => number = Math.random,
): number {
  const lo = Math.max(0, Math.min(minSeconds, maxSeconds));
  const hi = Math.max(lo, maxSeconds);
  const seconds = lo + rng() * (hi - lo);
  return Math.round(seconds * 1000);
}

/**
 * Tracks consecutive send failures and signals an automatic stop when
 * `limit` (default 3) sends in a row fail. Any single success resets the run.
 */
export class ConsecutiveFailureTracker {
  private readonly limit: number;
  private count = 0;
  private lastErrorMessage: string | null = null;

  constructor(limit = CONSECUTIVE_FAILURE_STOP_LIMIT) {
    this.limit = Math.max(1, limit);
  }

  recordSuccess(): void {
    this.count = 0;
    this.lastErrorMessage = null;
  }

  recordFailure(errorMessage?: string | null): {
    shouldStop: boolean;
    consecutiveFailures: number;
    lastError: string;
  } {
    this.count += 1;
    this.lastErrorMessage = errorMessage?.trim() || 'Send failed';
    return {
      shouldStop: this.count >= this.limit,
      consecutiveFailures: this.count,
      lastError: this.lastErrorMessage,
    };
  }

  get consecutiveFailures(): number {
    return this.count;
  }
}

/**
 * Permanent Meta & validation error codes/patterns where retrying the same
 * recipient is futile (not on WhatsApp, landline, invalid phone, blocked).
 */
const NON_FIXABLE_ERROR_CODES = new Set<number>([
  131026, // Message undeliverable / not a WhatsApp account
  131021, // Recipient cannot be sender
  131031, // Account locked
  131051, // Unsupported message type
  368,    // Temporarily blocked for policy violation
  135000, // Generic user error non-retryable without data change
]);

const NON_FIXABLE_MESSAGE_PATTERNS: readonly RegExp[] = [
  /not\s+on\s+whatsapp/i,
  /undeliverable/i,
  /landline/i,
  /toll-?free/i,
  /cannot\s+receive\s+whatsapp/i,
  /no\s+valid\s+phone/i,
  /invalid\s+phone\s+format/i,
  /\b131026\b/,
  /\b131021\b/,
];

/**
 * Return `true` when a failed broadcast recipient has a potentially fixable error
 * (e.g. template parameter mismatch #131008, rate limit #130429/#131048/#131056,
 * transient network/5xx error, token/template config fix), vs a permanent bad number.
 */
export function isFixableBroadcastFailure(input: {
  errorCode?: number | null;
  errorMessage?: string | null;
}): boolean {
  const code = input.errorCode;
  const msg = (input.errorMessage ?? '').trim();

  if (typeof code === 'number' && NON_FIXABLE_ERROR_CODES.has(code)) {
    return false;
  }

  // Try parsing inline `[131026]` prefix from legacy webhook error_message strings
  const inlineCodeMatch = /^\[(\d+)\]/.exec(msg);
  if (inlineCodeMatch) {
    const parsedCode = Number(inlineCodeMatch[1]);
    if (NON_FIXABLE_ERROR_CODES.has(parsedCode)) {
      return false;
    }
  }

  for (const pattern of NON_FIXABLE_MESSAGE_PATTERNS) {
    if (pattern.test(msg)) return false;
  }

  return true;
}

export interface BroadcastResultExportRow {
  sourceRow?: Record<string, string> | null;
  fallbackName?: string;
  finalPhone: string;
  finalMessage: string;
  status: string;
  errorCode?: number | null;
  errorMessage?: string | null;
  sentAt?: string | null;
}

function escapeCsvCell(value: string): string {
  return `"${String(value ?? '').replace(/"/g, '""')}"`;
}

/**
 * Build a CSV containing all original imported columns first (union of keys in
 * encounter order), followed by:
 * `final_phone, final_message, status, error, sent_at`.
 */
export function buildBroadcastResultsCsv(
  rows: BroadcastResultExportRow[],
): string {
  const originalColumns: string[] = [];
  const seenCols = new Set<string>();
  const trailingCols = new Set([
    'final_phone',
    'final_message',
    'status',
    'error',
    'sent_at',
  ]);

  for (const row of rows) {
    if (!row.sourceRow) continue;
    for (const key of Object.keys(row.sourceRow)) {
      if (!seenCols.has(key) && !trailingCols.has(key.toLowerCase())) {
        seenCols.add(key);
        originalColumns.push(key);
      }
    }
  }

  // Guarantee at least contact name if sourceRow was absent (CRM audience)
  if (originalColumns.length === 0) {
    originalColumns.push('name');
  }

  const headers = [
    ...originalColumns,
    'final_phone',
    'final_message',
    'status',
    'error',
    'sent_at',
  ];

  const lines: string[] = [headers.map(escapeCsvCell).join(',')];

  for (const row of rows) {
    const origValues = originalColumns.map((col) => {
      if (row.sourceRow && col in row.sourceRow) {
        return row.sourceRow[col] ?? '';
      }
      if (col === 'name') return row.fallbackName ?? '';
      return '';
    });

    const formattedError = row.errorMessage
      ? row.errorCode && !row.errorMessage.includes(`[${row.errorCode}]`)
        ? `[${row.errorCode}] ${row.errorMessage}`
        : row.errorMessage
      : '';

    const record = [
      ...origValues,
      row.finalPhone,
      row.finalMessage,
      row.status,
      formattedError,
      row.sentAt ?? '',
    ];
    lines.push(record.map(escapeCsvCell).join(','));
  }

  return lines.join('\n');
}
