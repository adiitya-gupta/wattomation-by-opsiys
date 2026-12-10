import { describe, expect, it } from 'vitest';
import type { MessageTemplate } from '@/types';
import { buildSendComponents } from './whatsapp/template-send-builder';
import {
  buildBatchPersonalizationPreview,
  renderRowPersonalMessage,
  resolveRecipientSend,
} from './broadcast-personalize';

function makeTemplate(overrides: Partial<MessageTemplate> = {}): MessageTemplate {
  return {
    id: 'tpl-1',
    user_id: 'u-1',
    name: 'clinic_intro',
    category: 'Marketing',
    language: 'en_US',
    body_text: 'Hi {{1}}, we partner with {{2}} on patient follow-ups.',
    created_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('renderRowPersonalMessage', () => {
  it('prefers the row message column over the UI message template', () => {
    const res = renderRowPersonalMessage(
      {
        phone: '+971501234567',
        name: 'Dr. Sara',
        company: 'Apex Clinic',
        message: 'Custom cell message for Sara',
      },
      'Hi {first_name} from {company}',
    );
    expect(res.fromRowCell).toBe(true);
    expect(res.messageText).toBe('Custom cell message for Sara');
    expect(res.emptyPlaceholders).toEqual([]);
  });

  it('fills {name}, {first_name}, {company}, and extra {column_name} placeholders', () => {
    const res = renderRowPersonalMessage(
      {
        phone: '+971501234567',
        name: 'Sara Khan',
        company: 'Apex Clinic',
        variables: { city: 'Dubai', treatment_type: 'Dental' },
      },
      'Hi {first_name} ({name}) at {company} in {city} for {treatment_type}!',
    );
    expect(res.messageText).toBe(
      'Hi Sara (Sara Khan) at Apex Clinic in Dubai for Dental!',
    );
    expect(res.emptyPlaceholders).toEqual([]);
  });

  it('records empty placeholders for warning before sending', () => {
    const res = renderRowPersonalMessage(
      { phone: '+971501234567', name: 'there', variables: {} },
      'Hi {name}, saw {company} in {city}',
    );
    expect(res.emptyPlaceholders).toEqual(['company', 'city']);
  });
});

describe('resolveRecipientSend & buildSendComponents (#131008 protection)', () => {
  it('applies fallbacks ("there" for name, company fallback) so parameters are never empty', () => {
    const tpl = makeTemplate();
    const resolved = resolveRecipientSend(
      tpl,
      { phone: '+971501234567', name: '', company: 'Smile Dental' },
      '',
      {
        body: {
          1: { source: 'name', onEmpty: 'fallback' },
          2: { source: 'company', onEmpty: 'fallback' },
        },
      },
    );

    expect(resolved.skipReason).toBeUndefined();
    expect(resolved.bodyParams).toEqual(['Smile Dental', 'Smile Dental']);
    const components = buildSendComponents(tpl, resolved.messageParams);
    expect(components).toEqual([
      {
        type: 'body',
        parameters: [
          { type: 'text', text: 'Smile Dental' },
          { type: 'text', text: 'Smile Dental' },
        ],
      },
    ]);
  });

  it('uses "there" when name and company are both missing, or skips when configured', () => {
    const tpl = makeTemplate({ body_text: 'Hello {{1}}, offer for {{2}}.' });

    const fallbackSend = resolveRecipientSend(
      tpl,
      { phone: '+971501234567', name: '' },
      '',
      {
        body: {
          1: { source: 'name', onEmpty: 'fallback' },
          2: { source: 'fixed', fixedValue: 'UAE Clinics' },
        },
      },
    );
    expect(fallbackSend.bodyParams).toEqual(['there', 'UAE Clinics']);

    const skippedSend = resolveRecipientSend(
      tpl,
      { phone: '+971501234567', name: 'Ada', company: '' },
      '',
      {
        body: {
          1: { source: 'name', onEmpty: 'fallback' },
          2: { source: 'company', onEmpty: 'skip' },
        },
      },
    );
    expect(skippedSend.skipReason).toMatch(/body \{\{2\}\}/i);
  });

  it('maps header {{1}} and URL button {{1}} in addition to body variables', () => {
    const tpl = makeTemplate({
      header_type: 'text',
      header_content: 'For {{1}}',
      body_text: 'Hi {{1}}',
      buttons: [{ type: 'URL', text: 'View', url: 'https://example.com/{{1}}' }],
    });

    const resolved = resolveRecipientSend(
      tpl,
      {
        phone: '+971501234567',
        name: 'Ada',
        company: 'Analytical',
        variables: { slug: 'apex-1' },
      },
      '',
      {
        headerText: { source: 'company' },
        body: { 1: { source: 'name' } },
        buttons: { 0: { source: 'col:slug' } },
      },
    );

    const components = buildSendComponents(tpl, resolved.messageParams);
    expect(components).toEqual([
      { type: 'header', parameters: [{ type: 'text', text: 'Analytical' }] },
      { type: 'body', parameters: [{ type: 'text', text: 'Ada' }] },
      { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: 'apex-1' }] },
    ]);
  });

  it('rejects empty string body params directly in buildSendComponents to prevent Meta #131008', () => {
    const tpl = makeTemplate({ body_text: 'Hi {{1}}' });
    expect(() => buildSendComponents(tpl, { body: ['   '] })).toThrow(/131008/);
  });

  it('previews up to first 5 personalized messages and counts empty placeholders', () => {
    const rows = Array.from({ length: 7 }, (_, i) => ({
      phone: `+97150123456${i}`,
      name: `Lead ${i}`,
      company: i < 2 ? '' : `Clinic ${i}`,
    }));
    const preview = buildBatchPersonalizationPreview(
      null,
      rows,
      'Hi {name} from {company}',
      { body: {} },
      5,
    );
    expect(preview.previews).toHaveLength(5);
    expect(preview.emptyPlaceholderCounts.company).toBe(2);
  });
});
