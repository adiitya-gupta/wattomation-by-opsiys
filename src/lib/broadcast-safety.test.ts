import { describe, expect, it } from 'vitest';
import {
  buildBroadcastResultsCsv,
  ConsecutiveFailureTracker,
  DEFAULT_DAILY_SEND_LIMIT,
  getRandomSendDelayMs,
  isFixableBroadcastFailure,
} from './broadcast-safety';

describe('safe sending defaults & delay', () => {
  it('uses a default daily limit of 15 and random 20-40s delays', () => {
    expect(DEFAULT_DAILY_SEND_LIMIT).toBe(15);
    expect(getRandomSendDelayMs(20, 40, () => 0)).toBe(20_000);
    expect(getRandomSendDelayMs(20, 40, () => 1)).toBe(40_000);
    expect(getRandomSendDelayMs(20, 40, () => 0.5)).toBe(30_000);
  });

  it('stops after 3 consecutive failures and resets on a success', () => {
    const tracker = new ConsecutiveFailureTracker(3);
    expect(tracker.recordFailure('err 1').shouldStop).toBe(false);
    expect(tracker.recordFailure('err 2').shouldStop).toBe(false);
    tracker.recordSuccess();
    expect(tracker.consecutiveFailures).toBe(0);
    expect(tracker.recordFailure('err a').shouldStop).toBe(false);
    expect(tracker.recordFailure('err b').shouldStop).toBe(false);
    const third = tracker.recordFailure('err c');
    expect(third.shouldStop).toBe(true);
    expect(third.consecutiveFailures).toBe(3);
    expect(third.lastError).toBe('err c');
  });
});

describe('isFixableBroadcastFailure', () => {
  it('excludes permanent undeliverable / non-WhatsApp / landline errors', () => {
    expect(
      isFixableBroadcastFailure({ errorCode: 131026, errorMessage: 'Message undeliverable' }),
    ).toBe(false);
    expect(
      isFixableBroadcastFailure({ errorMessage: '[131026] Undeliverable' }),
    ).toBe(false);
    expect(
      isFixableBroadcastFailure({ errorMessage: 'UAE landline cannot receive WhatsApp' }),
    ).toBe(false);
    expect(
      isFixableBroadcastFailure({ errorMessage: 'No valid phone number on contact' }),
    ).toBe(false);
  });

  it('keeps fixable template / parameter / rate-limit errors eligible for retry', () => {
    expect(
      isFixableBroadcastFailure({ errorCode: 131008, errorMessage: 'Required parameter is missing' }),
    ).toBe(true);
    expect(
      isFixableBroadcastFailure({ errorCode: 130429, errorMessage: 'Rate limit hit' }),
    ).toBe(true);
    expect(
      isFixableBroadcastFailure({ errorMessage: 'Fetch timed out' }),
    ).toBe(true);
  });
});

describe('buildBroadcastResultsCsv', () => {
  it('includes original imported columns plus final_phone, final_message, status, error, sent_at', () => {
    const csv = buildBroadcastResultsCsv([
      {
        sourceRow: { Company: 'Apex Clinic', 'Mobile No.': '0501234567', City: 'Dubai' },
        finalPhone: '+971501234567',
        finalMessage: 'Hi Apex Clinic',
        status: 'sent',
        sentAt: '2026-12-10T10:00:00Z',
      },
      {
        sourceRow: { Company: 'Smile Dental', 'Mobile No.': '0529998888', City: 'Abu Dhabi' },
        finalPhone: '+971529998888',
        finalMessage: 'Hi Smile Dental',
        status: 'failed',
        errorCode: 131008,
        errorMessage: 'Required parameter is missing',
        sentAt: '',
      },
    ]);

    const lines = csv.split('\n');
    expect(lines[0]).toBe(
      '"Company","Mobile No.","City","final_phone","final_message","status","error","sent_at"',
    );
    expect(lines[1]).toContain('"Apex Clinic","0501234567","Dubai","+971501234567","Hi Apex Clinic","sent","","2026-12-10T10:00:00Z"');
    expect(lines[2]).toContain('"[131008] Required parameter is missing"');
  });
});
