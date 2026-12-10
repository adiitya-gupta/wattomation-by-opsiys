/**
 * Message personalisation and Meta template variable resolution for
 * bulk WhatsApp broadcasts.
 *
 * Pure module (safe in browser client components and Vitest Node tests).
 */

import type { CsvAudienceRow } from '@/lib/broadcast-audience';
import type { SendTimeParams } from '@/lib/whatsapp/template-send-builder';
import { extractVariableIndices } from '@/lib/whatsapp/template-validators';
import type { MessageTemplate } from '@/types';

export type TemplateVarSource =
  | 'name'
  | 'first_name'
  | 'company'
  | 'phone'
  | 'row_message'
  | 'custom_message'
  | 'fixed'
  | `col:${string}`;

export type EmptyVarBehavior = 'fallback' | 'skip';

export interface TemplateVarBinding {
  source: TemplateVarSource;
  /** Literal value when `source === 'fixed'`, or fallback override when blank. */
  fixedValue?: string;
  /** Behavior when resolved text is blank after fallbacks. Default: `'fallback'`. */
  onEmpty?: EmptyVarBehavior;
  /** Optional custom fallback when source value is empty. */
  fallbackValue?: string;
}

export interface BroadcastTemplateMappingConfig {
  /** Body `{{1}}, {{2}}, ...` keyed by 1-based variable index. */
  body: Record<number, TemplateVarBinding>;
  /** Header text `{{1}}`, when template header is `text` with `{{1}}`. */
  headerText?: TemplateVarBinding;
  /** Media URL override when template header is `image`/`video`/`document`. */
  headerMediaUrl?: string;
  /** URL / COPY_CODE button variable bindings keyed by button index (0-based). */
  buttons?: Record<number, TemplateVarBinding>;
}

export interface RenderedMessageResult {
  /** Final personalized free-text / row message (empty string if neither row msg nor UI template). */
  messageText: string;
  /** Whether the message came from the row's own `message` column. */
  fromRowCell: boolean;
  /** Any `{placeholder}` names in the custom UI template that resolved empty for this row. */
  emptyPlaceholders: string[];
}

export interface ResolvedRecipientSend {
  phone: string;
  name: string;
  /** Structured send-time params guaranteed to contain zero blank parameter values. */
  messageParams: SendTimeParams;
  /** Ordered body values for backwards-compatible callers / `template_params` persistence. */
  bodyParams: string[];
  /** Personalized message from row cell or UI message template (used when 24h session open). */
  freeTextMessage: string;
  /** Human-readable final message text for preview UI and results CSV export. */
  finalMessage: string;
  /** Placeholders in UI message template that were blank on this row. */
  emptyPlaceholders: string[];
  /** Set when this row cannot satisfy required template variables cleanly and must be skipped. */
  skipReason?: string;
}

const PLACEHOLDER_REGEX = /\{([a-zA-Z0-9_.\-\s]+)\}/g;

/** Normalize a placeholder key (e.g. `First Name` -> `first_name`). */
function normPlaceholderKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/** Look up any placeholder value on a lead row (`{name}`, `{first_name}`, `{company}`, `{column_name}`). */
export function lookupLeadField(row: CsvAudienceRow, rawKey: string): string {
  const key = normPlaceholderKey(rawKey);
  if (!key) return '';

  if (key === 'phone' || key === 'mobile' || key === 'whatsapp') {
    return (row.phone ?? '').trim();
  }
  if (key === 'company' || key === 'business' || key === 'clinic') {
    return (
      row.company?.trim() ||
      row.variables?.company?.trim() ||
      ''
    );
  }
  if (key === 'name' || key === 'contact' || key === 'contact_name' || key === 'full_name') {
    return (
      row.name?.trim() ||
      row.company?.trim() ||
      row.variables?.name?.trim() ||
      ''
    );
  }
  if (key === 'first_name' || key === 'firstname') {
    const explicit = row.variables?.first_name?.trim();
    if (explicit) return explicit;
    const base = row.name?.trim() || row.company?.trim() || '';
    return base ? base.split(/\s+/)[0] : '';
  }

  if (row.variables && key in row.variables) {
    return (row.variables[key] ?? '').trim();
  }
  if (row.rawRow) {
    for (const [colHeader, colVal] of Object.entries(row.rawRow)) {
      if (normPlaceholderKey(colHeader) === key) {
        return (colVal ?? '').trim();
      }
    }
  }
  return '';
}

/**
 * Render the personalized text message for one row:
 * - If the row has a non-empty `message` cell, use it directly.
 * - Otherwise interpolate `{name}`, `{first_name}`, `{company}`, and any
 *   `{column_name}` inside `customMessageTemplate`.
 */
export function renderRowPersonalMessage(
  row: CsvAudienceRow,
  customMessageTemplate: string,
): RenderedMessageResult {
  const rowMsg = (row.message ?? '').trim();
  if (rowMsg) {
    return {
      messageText: rowMsg,
      fromRowCell: true,
      emptyPlaceholders: [],
    };
  }

  const template = customMessageTemplate ?? '';
  if (!template.trim()) {
    return {
      messageText: '',
      fromRowCell: false,
      emptyPlaceholders: [],
    };
  }

  const emptyPlaceholders: string[] = [];
  const seenEmpty = new Set<string>();

  const rendered = template.replace(PLACEHOLDER_REGEX, (_, token: string) => {
    const key = token.trim();
    const val = lookupLeadField(row, key);
    if (!val && !seenEmpty.has(key)) {
      seenEmpty.add(key);
      emptyPlaceholders.push(key);
    }
    return val;
  });

  return {
    messageText: rendered.replace(/\n{3,}/g, '\n\n').trim(),
    fromRowCell: false,
    emptyPlaceholders,
  };
}

/** Resolve a single Meta template variable binding with non-empty fallback guarantees. */
function resolveBindingValue(
  binding: TemplateVarBinding | undefined,
  row: CsvAudienceRow,
  freeTextMessage: string,
  varLabel: string,
): { value: string; skipReason?: string } {
  const b: TemplateVarBinding = binding ?? { source: 'name', onEmpty: 'fallback' };
  let raw = '';
  let defaultFallback = 'there';

  if (b.source === 'fixed') {
    raw = (b.fixedValue ?? '').trim();
    defaultFallback = '';
  } else if (b.source === 'name') {
    raw = row.name?.trim() || row.company?.trim() || '';
    defaultFallback = row.company?.trim() || 'there';
  } else if (b.source === 'first_name') {
    const first = lookupLeadField(row, 'first_name');
    raw = first || row.company?.trim() || '';
    defaultFallback = row.company?.trim() || 'there';
  } else if (b.source === 'company') {
    raw = lookupLeadField(row, 'company');
    defaultFallback = row.name?.trim() && row.name.trim() !== 'there'
      ? row.name.trim()
      : 'your team';
  } else if (b.source === 'phone') {
    raw = row.phone.trim();
    defaultFallback = '';
  } else if (b.source === 'row_message') {
    raw = (row.message ?? '').trim() || freeTextMessage.trim();
    defaultFallback = '';
  } else if (b.source === 'custom_message') {
    raw = freeTextMessage.trim();
    defaultFallback = '';
  } else if (b.source.startsWith('col:')) {
    const colKey = b.source.slice(4);
    raw = lookupLeadField(row, colKey);
    const norm = normPlaceholderKey(colKey);
    if (norm === 'company' || norm === 'business' || norm === 'clinic' || norm === 'organization' || norm === 'organisation' || norm === 'brand') {
      defaultFallback = row.name?.trim() || 'your team';
    } else if (norm === 'name' || norm === 'contact' || norm === 'contact_name' || norm === 'first_name' || norm === 'full_name' || norm === 'owner' || norm === 'person') {
      defaultFallback = row.company?.trim() || 'there';
    } else {
      defaultFallback = (b.fallbackValue ?? '').trim() || 'there';
    }
  }

  if (raw) {
    return { value: raw };
  }

  if (b.onEmpty === 'skip') {
    return {
      value: '',
      skipReason: `Missing value for ${varLabel} (row skipped instead of sending empty parameter)`,
    };
  }

  const fallback = (b.fallbackValue ?? '').trim() || defaultFallback;
  if (fallback) {
    return { value: fallback };
  }

  return {
    value: '',
    skipReason: `Empty value for ${varLabel} and no fallback configured`,
  };
}

/** Substitute Meta `{{1}}`, `{{2}}` placeholders to produce human-readable final text. */
export function renderTemplateBodyText(
  template: MessageTemplate,
  params: SendTimeParams,
): string {
  let body = template.body_text ?? '';
  const bodyIndices = extractVariableIndices(body);
  bodyIndices.forEach((varNum, pos) => {
    const val = params.body?.[pos] ?? '';
    body = body.replace(new RegExp(`\\{\\{${varNum}\\}\\}`, 'g'), val);
  });

  if (template.header_type === 'text' && template.header_content) {
    const header = template.header_content.replace(
      /\{\{1\}\}/g,
      params.headerText ?? '',
    );
    return `${header}\n\n${body}`.trim();
  }
  return body.trim();
}

/**
 * Build exact, non-empty `SendTimeParams` + `finalMessage` for one lead row.
 * Prevents Meta #131008 ("Required parameter is missing") by either applying
 * fallbacks ("there" / company name) or marking `skipReason`.
 */
export function resolveRecipientSend(
  template: MessageTemplate | null,
  row: CsvAudienceRow,
  customMessageTemplate: string,
  config: BroadcastTemplateMappingConfig,
): ResolvedRecipientSend {
  const renderedPersonal = renderRowPersonalMessage(row, customMessageTemplate);
  const freeTextMessage = renderedPersonal.messageText;

  if (!template) {
    return {
      phone: row.phone,
      name: row.name || row.company || 'there',
      messageParams: {},
      bodyParams: [],
      freeTextMessage,
      finalMessage: freeTextMessage,
      emptyPlaceholders: renderedPersonal.emptyPlaceholders,
      skipReason: freeTextMessage ? undefined : 'No template or message text provided',
    };
  }

  // 1. Body variables sorted ascending ({{1}}, {{2}}, ...)
  const bodyIndices = extractVariableIndices(template.body_text);
  const bodyParams: string[] = [];

  for (const idx of bodyIndices) {
    const res = resolveBindingValue(
      config.body[idx],
      row,
      freeTextMessage,
      `body {{${idx}}}`,
    );
    if (res.skipReason) {
      return {
        phone: row.phone,
        name: row.name || row.company || 'there',
        messageParams: {},
        bodyParams: [],
        freeTextMessage,
        finalMessage: freeTextMessage,
        emptyPlaceholders: renderedPersonal.emptyPlaceholders,
        skipReason: res.skipReason,
      };
    }
    bodyParams.push(res.value);
  }

  const messageParams: SendTimeParams = {};
  if (bodyParams.length > 0) {
    messageParams.body = bodyParams;
  }

  // 2. Header variable or media override
  if (
    template.header_type === 'text' &&
    extractVariableIndices(template.header_content ?? '').length > 0
  ) {
    const res = resolveBindingValue(
      config.headerText,
      row,
      freeTextMessage,
      'header {{1}}',
    );
    if (res.skipReason) {
      return {
        phone: row.phone,
        name: row.name || row.company || 'there',
        messageParams: {},
        bodyParams: [],
        freeTextMessage,
        finalMessage: freeTextMessage,
        emptyPlaceholders: renderedPersonal.emptyPlaceholders,
        skipReason: res.skipReason,
      };
    }
    messageParams.headerText = res.value;
  } else if (
    template.header_type === 'image' ||
    template.header_type === 'video' ||
    template.header_type === 'document'
  ) {
    const mediaUrl = config.headerMediaUrl?.trim() || template.header_media_url?.trim();
    if (!mediaUrl) {
      return {
        phone: row.phone,
        name: row.name || row.company || 'there',
        messageParams: {},
        bodyParams: [],
        freeTextMessage,
        finalMessage: freeTextMessage,
        emptyPlaceholders: renderedPersonal.emptyPlaceholders,
        skipReason: `Missing ${template.header_type} header media URL`,
      };
    }
    if (config.headerMediaUrl?.trim()) {
      messageParams.headerMediaUrl = config.headerMediaUrl.trim();
    }
  }

  // 3. URL & COPY_CODE buttons
  if (template.buttons?.length) {
    const buttonParams: Record<number, string> = {};
    for (let i = 0; i < template.buttons.length; i++) {
      const btn = template.buttons[i];
      if (btn.type === 'URL' && extractVariableIndices(btn.url).length > 0) {
        const res = resolveBindingValue(
          config.buttons?.[i],
          row,
          freeTextMessage,
          `URL button #${i + 1} {{1}}`,
        );
        if (res.skipReason) {
          return {
            phone: row.phone,
            name: row.name || row.company || 'there',
            messageParams: {},
            bodyParams: [],
            freeTextMessage,
            finalMessage: freeTextMessage,
            emptyPlaceholders: renderedPersonal.emptyPlaceholders,
            skipReason: res.skipReason,
          };
        }
        buttonParams[i] = res.value;
      } else if (btn.type === 'COPY_CODE') {
        const override = config.buttons?.[i];
        if (override) {
          const res = resolveBindingValue(
            override,
            row,
            freeTextMessage,
            `Copy-code button #${i + 1}`,
          );
          if (res.value) buttonParams[i] = res.value;
        }
      }
    }
    if (Object.keys(buttonParams).length > 0) {
      messageParams.buttonParams = buttonParams;
    }
  }

  const finalMessage =
    freeTextMessage || renderTemplateBodyText(template, messageParams);

  return {
    phone: row.phone,
    name: row.name || row.company || 'there',
    messageParams,
    bodyParams,
    freeTextMessage,
    finalMessage,
    emptyPlaceholders: renderedPersonal.emptyPlaceholders,
  };
}

/**
 * Produce a live preview of the first N (default 5) final messages plus
 * aggregate warnings about any blank `{placeholder}` tokens across all rows.
 */
export function buildBatchPersonalizationPreview(
  template: MessageTemplate | null,
  rows: CsvAudienceRow[],
  customMessageTemplate: string,
  config: BroadcastTemplateMappingConfig,
  limit = 5,
): {
  previews: ResolvedRecipientSend[];
  emptyPlaceholderCounts: Record<string, number>;
  skippedCount: number;
} {
  const emptyPlaceholderCounts: Record<string, number> = {};
  const previews: ResolvedRecipientSend[] = [];
  let skippedCount = 0;

  for (let i = 0; i < rows.length; i++) {
    const resolved = resolveRecipientSend(
      template,
      rows[i],
      customMessageTemplate,
      config,
    );
    if (i < limit) previews.push(resolved);
    if (resolved.skipReason) skippedCount++;
    for (const key of resolved.emptyPlaceholders) {
      emptyPlaceholderCounts[key] = (emptyPlaceholderCounts[key] ?? 0) + 1;
    }
  }

  return { previews, emptyPlaceholderCounts, skippedCount };
}
