'use client';

import { useEffect, useMemo, useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import type { AudienceConfig, CsvAudienceRow } from '@/lib/broadcast-audience';
import {
  buildBatchPersonalizationPreview,
  type BroadcastTemplateMappingConfig,
  type EmptyVarBehavior,
  type TemplateVarBinding,
  type TemplateVarSource,
} from '@/lib/broadcast-personalize';
import { extractVariableIndices } from '@/lib/whatsapp/template-validators';
import { Contact, CustomField, MessageTemplate } from '@/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Eye,
  ImageIcon,
  Loader2,
  MessageSquareText,
} from 'lucide-react';
import { useTranslations } from 'next-intl';

export type VariableType = 'static' | 'field' | 'custom_field';

export interface VariableMapping {
  type: VariableType;
  value: string;
}

interface Step3Props {
  template: MessageTemplate;
  audience: AudienceConfig;
  variables: Record<string, VariableMapping>;
  onUpdate: (variables: Record<string, VariableMapping>) => void;
  mappingConfig: BroadcastTemplateMappingConfig;
  onMappingConfigChange: (config: BroadcastTemplateMappingConfig) => void;
  customMessageTemplate: string;
  onCustomMessageTemplateChange: (value: string) => void;
  /** Media URL for an IMAGE/VIDEO/DOCUMENT header, when the template has one. */
  headerMediaUrl: string;
  onHeaderMediaUrlChange: (url: string) => void;
  onNext: () => void;
  onBack: () => void;
}

const MEDIA_HEADER_TYPES = ['image', 'video', 'document'] as const;
type MediaHeaderType = (typeof MEDIA_HEADER_TYPES)[number];

function isMediaHeaderType(value: unknown): value is MediaHeaderType {
  return MEDIA_HEADER_TYPES.includes(value as MediaHeaderType);
}

function isValidHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

const SAMPLE_CONTACT: Contact = {
  id: 'sample',
  user_id: '',
  account_id: '',
  name: 'John Doe',
  phone: '+1234567890',
  email: 'john@example.com',
  company: 'Acme Corp',
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
};

export function Step3Personalize({
  template,
  audience,
  variables,
  onUpdate,
  mappingConfig,
  onMappingConfigChange,
  customMessageTemplate,
  onCustomMessageTemplateChange,
  headerMediaUrl,
  onHeaderMediaUrlChange,
  onNext,
  onBack,
}: Step3Props) {
  const t = useTranslations('Broadcasts.wizard');
  const [customFields, setCustomFields] = useState<CustomField[]>([]);
  const [firstContact, setFirstContact] = useState<Contact | null>(null);
  const [firstContactCustomValues, setFirstContactCustomValues] = useState<
    Map<string, string>
  >(new Map());
  const [loadingPreview, setLoadingPreview] = useState(true);

  // Load user's custom fields + a representative contact for the
  // live preview. Fall back to sample data if no contacts exist yet.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const supabase = createClient();
      const [fieldsRes, contactRes] = await Promise.all([
        supabase.from('custom_fields').select('*').order('field_name'),
        supabase
          .from('contacts')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle(),
      ]);
      if (cancelled) return;

      setCustomFields(fieldsRes.data ?? []);

      const contact = contactRes.data ?? null;
      setFirstContact(contact);

      if (contact) {
        const { data: customVals } = await supabase
          .from('contact_custom_values')
          .select('custom_field_id, value')
          .eq('contact_id', contact.id);
        if (!cancelled) {
          const map = new Map<string, string>();
          for (const row of customVals ?? []) {
            map.set(row.custom_field_id, row.value ?? '');
          }
          setFirstContactCustomValues(map);
        }
      }
      setLoadingPreview(false);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Numeric-aware extraction ensures {{1}}, {{2}} ... {{10}} are always ordered accurately.
  const bodyIndices = useMemo(
    () => extractVariableIndices(template.body_text),
    [template.body_text],
  );
  const placeholders = useMemo(
    () => bodyIndices.map((idx) => `{{${idx}}}`),
    [bodyIndices],
  );

  const hasHeaderTextVar = useMemo(
    () =>
      template.header_type === 'text' &&
      extractVariableIndices(template.header_content ?? '').length > 0,
    [template.header_type, template.header_content],
  );

  const variableButtonEntries = useMemo(
    () =>
      (template.buttons ?? [])
        .map((btn, index) => ({ btn, index }))
        .filter(
          ({ btn }) =>
            (btn.type === 'URL' && extractVariableIndices(btn.url).length > 0) ||
            btn.type === 'COPY_CODE',
        ),
    [template.buttons],
  );

  // Discover all extra columns imported from CSV/XLSX
  const importedColumnKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const row of audience.csvContacts ?? []) {
      for (const k of Object.keys(row.variables ?? {})) {
        if (!['name', 'first_name', 'company', 'phone'].includes(k)) {
          keys.add(k);
        }
      }
    }
    return [...keys];
  }, [audience.csvContacts]);

  // Seed default non-empty bindings for body/header/buttons so users never
  // accidentally start with blank params (#131008 protection).
  useEffect(() => {
    let changed = false;
    const nextBody = { ...mappingConfig.body };
    for (const idx of bodyIndices) {
      if (!nextBody[idx]) {
        nextBody[idx] = {
          source: idx === 1 ? 'name' : idx === 2 ? 'company' : 'name',
          onEmpty: 'fallback',
        };
        changed = true;
      }
    }
    let nextHeaderText = mappingConfig.headerText;
    if (hasHeaderTextVar && !nextHeaderText) {
      nextHeaderText = { source: 'name', onEmpty: 'fallback' };
      changed = true;
    }
    const nextButtons = { ...(mappingConfig.buttons ?? {}) };
    for (const { btn, index } of variableButtonEntries) {
      if (!nextButtons[index]) {
        nextButtons[index] =
          btn.type === 'COPY_CODE'
            ? { source: 'fixed', fixedValue: btn.example || 'PROMO', onEmpty: 'fallback' }
            : { source: 'fixed', fixedValue: '', onEmpty: 'skip' };
        changed = true;
      }
    }
    if (changed) {
      onMappingConfigChange({
        ...mappingConfig,
        body: nextBody,
        headerText: nextHeaderText,
        buttons: nextButtons,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [template.id, bodyIndices.join(','), hasHeaderTextVar, variableButtonEntries.length]);

  // Templates with an IMAGE/VIDEO/DOCUMENT header need a media URL at
  // send time — Meta requires the media component on every delivery and
  // rejects the broadcast without it. The field is hidden for text-only
  // headers.
  const mediaHeaderType = isMediaHeaderType(template.header_type)
    ? template.header_type
    : null;

  // Seed the field with the template's stored sample URL the first time
  // we land on a media-header template, so the common "reuse the
  // approved media" case needs no typing. Only seeds when empty to avoid
  // clobbering a URL the user already edited.
  useEffect(() => {
    if (mediaHeaderType && !headerMediaUrl && template.header_media_url) {
      onHeaderMediaUrlChange(template.header_media_url);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mediaHeaderType, template.header_media_url]);

  const headerMediaError = useMemo<'missing' | 'invalid' | null>(() => {
    if (!mediaHeaderType) return null;
    const value = headerMediaUrl.trim();
    if (!value) return 'missing';
    if (!isValidHttpUrl(value)) return 'invalid';
    return null;
  }, [mediaHeaderType, headerMediaUrl]);

  /**
   * Check that header text {{1}}, body {{N}}, fixed text inputs, and URL buttons
   * have valid configurations. Column/field mappings guarantee non-empty sends
   * via fallback or explicit skip rules.
   */
  const unmappedKeys = useMemo(() => {
    const missing: string[] = [];
    for (const idx of bodyIndices) {
      const b = mappingConfig.body[idx];
      if (!b || (b.source === 'fixed' && !b.fixedValue?.trim())) {
        missing.push(`{{${idx}}}`);
      }
    }
    if (hasHeaderTextVar) {
      const hb = mappingConfig.headerText;
      if (!hb || (hb.source === 'fixed' && !hb.fixedValue?.trim())) {
        missing.push('header {{1}}');
      }
    }
    for (const { btn, index } of variableButtonEntries) {
      if (btn.type === 'URL') {
        const bb = mappingConfig.buttons?.[index];
        if (!bb || (bb.source === 'fixed' && !bb.fixedValue?.trim())) {
          missing.push(`button #${index + 1} {{1}}`);
        }
      }
    }
    return missing;
  }, [bodyIndices, hasHeaderTextVar, variableButtonEntries, mappingConfig]);

  function syncLegacyVariableMirror(idx: number, binding: TemplateVarBinding) {
    const legacyPatch: VariableMapping =
      binding.source === 'fixed'
        ? { type: 'static', value: binding.fixedValue ?? '' }
        : { type: 'field', value: binding.source === 'company' ? 'company' : 'name' };
    onUpdate({
      ...variables,
      [String(idx)]: legacyPatch,
    });
  }

  function updateBodyBinding(idx: number, patch: Partial<TemplateVarBinding>) {
    const current = mappingConfig.body[idx] ?? {
      source: 'name' as TemplateVarSource,
      onEmpty: 'fallback' as EmptyVarBehavior,
    };
    const next = { ...current, ...patch };
    onMappingConfigChange({
      ...mappingConfig,
      body: { ...mappingConfig.body, [idx]: next },
    });
    syncLegacyVariableMirror(idx, next);
  }

  function updateHeaderBinding(patch: Partial<TemplateVarBinding>) {
    const current = mappingConfig.headerText ?? {
      source: 'name' as TemplateVarSource,
      onEmpty: 'fallback' as EmptyVarBehavior,
    };
    onMappingConfigChange({
      ...mappingConfig,
      headerText: { ...current, ...patch },
    });
  }

  function updateButtonBinding(index: number, patch: Partial<TemplateVarBinding>) {
    const current = mappingConfig.buttons?.[index] ?? {
      source: 'fixed' as TemplateVarSource,
      fixedValue: '',
      onEmpty: 'fallback' as EmptyVarBehavior,
    };
    onMappingConfigChange({
      ...mappingConfig,
      buttons: {
        ...(mappingConfig.buttons ?? {}),
        [index]: { ...current, ...patch },
      },
    });
  }

  // Keep headerMediaUrl mirrored into mappingConfig so builders read one source
  useEffect(() => {
    const trimmed = headerMediaUrl.trim();
    if ((mappingConfig.headerMediaUrl ?? '') !== trimmed) {
      onMappingConfigChange({
        ...mappingConfig,
        headerMediaUrl: trimmed || undefined,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [headerMediaUrl]);

  // Sample rows for the 5-row live preview
  const previewRows = useMemo<CsvAudienceRow[]>(() => {
    if (audience.type === 'csv' && audience.csvContacts?.length) {
      return audience.csvContacts;
    }
    const contact = firstContact ?? {
      ...SAMPLE_CONTACT,
      name: t('personalize.sampleName'),
      company: t('personalize.sampleCompany'),
    };
    const customVars: Record<string, string> = {};
    if (firstContact) {
      for (const cf of customFields) {
        const val = firstContactCustomValues.get(cf.id);
        if (val) customVars[cf.field_name.toLowerCase().replace(/[^a-z0-9]+/g, '_')] = val;
      }
    }
    return [
      {
        phone: contact.phone,
        name: contact.name || contact.company || 'there',
        company: contact.company,
        variables: customVars,
      },
    ];
  }, [
    audience.type,
    audience.csvContacts,
    firstContact,
    customFields,
    firstContactCustomValues,
    t,
  ]);

  const batchPreview = useMemo(
    () =>
      buildBatchPersonalizationPreview(
        template,
        previewRows,
        customMessageTemplate,
        mappingConfig,
        5,
      ),
    [template, previewRows, customMessageTemplate, mappingConfig],
  );

  const emptyPlaceholderEntries = useMemo(
    () => Object.entries(batchPreview.emptyPlaceholderCounts),
    [batchPreview.emptyPlaceholderCounts],
  );

  const previewLabel =
    audience.type === 'csv' && audience.csvContacts?.length
      ? `First ${Math.min(5, audience.csvContacts.length)} of ${audience.csvContacts.length} imported leads`
      : firstContact
        ? firstContact.name || firstContact.phone
        : t('personalize.previewSample');

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-foreground">{t('personalize.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('personalize.subtitle')}
        </p>
      </div>

      {mediaHeaderType && (
        <div className="rounded-xl border border-border bg-card/50 p-4">
          <div className="mb-3 flex items-center gap-2">
            <ImageIcon className="h-4 w-4 text-primary" />
            <p className="text-sm font-medium text-foreground">{t('personalize.headerImage')}</p>
            <span className="inline-flex items-center rounded-md bg-primary/10 px-2 py-0.5 text-xs font-medium uppercase text-primary">
              {mediaHeaderType}
            </span>
          </div>
          <label className="mb-1.5 block text-xs font-medium text-muted-foreground">
            {t('personalize.imageUrl')}
          </label>
          <Input
            type="url"
            value={headerMediaUrl}
            onChange={(e) => onHeaderMediaUrlChange(e.target.value)}
            placeholder={t('personalize.imageUrlPlaceholder')}
            className="border-border bg-muted text-foreground placeholder:text-muted-foreground"
          />
          <p className="mt-1.5 text-xs text-muted-foreground">
            {t('personalize.headerImageDesc')}
          </p>
          {mediaHeaderType === 'image' &&
            headerMediaError === null &&
            headerMediaUrl.trim() && (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={headerMediaUrl.trim()}
                alt={t('personalize.headerPreviewAlt')}
                className="mt-3 max-h-40 rounded-lg border border-border object-contain"
              />
            )}
          {headerMediaError && (
            <p className="mt-1.5 text-xs text-amber-300">
              {headerMediaError === 'missing'
                ? t('personalize.mediaUrlRequired')
                : t('personalize.mediaUrlInvalid')}
            </p>
          )}
        </div>
      )}

      {/* UI Personalized Message Composer (used for rows or open 24h sessions, or mapped into template variables) */}
      <div className="rounded-xl border border-border bg-card/50 p-4 space-y-3">
        <div className="flex items-center gap-2">
          <MessageSquareText className="h-4 w-4 text-primary" />
          <p className="text-sm font-medium text-foreground">
            Personalized Message Template (optional — row message cell overrides this)
          </p>
        </div>
        <textarea
          value={customMessageTemplate}
          onChange={(e) => onCustomMessageTemplateChange(e.target.value)}
          rows={3}
          placeholder="Hi {first_name}, reaching out regarding {company}. Use {column_name} for any spreadsheet column."
          className="w-full rounded-lg border border-border bg-muted px-3 py-2 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-primary"
        />
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="text-muted-foreground">Insert variable:</span>
          {['name', 'first_name', 'company', ...importedColumnKeys].map((token) => (
            <button
              key={token}
              type="button"
              onClick={() =>
                onCustomMessageTemplateChange(
                  `${customMessageTemplate}${customMessageTemplate && !customMessageTemplate.endsWith(' ') ? ' ' : ''}{${token}}`,
                )
              }
              className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[11px] text-primary hover:bg-primary/10"
            >
              {`{${token}}`}
            </button>
          ))}
        </div>
        {emptyPlaceholderEntries.length > 0 && (
          <div className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              Empty placeholder warning:{' '}
              {emptyPlaceholderEntries
                .map(([key, count]) => `{${key}} (${count} row${count === 1 ? '' : 's'})`)
                .join(', ')}{' '}
              will resolve blank for some leads.
            </span>
          </div>
        )}
      </div>

      {/* Header text {{1}} mapping when present */}
      {hasHeaderTextVar && (
        <div className="rounded-xl border border-border bg-card/50 p-4 space-y-3">
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center rounded-md bg-primary/10 px-2 py-0.5 text-xs font-mono font-medium text-primary">
              Header {'{{1}}'}
            </span>
            <p className="text-xs text-muted-foreground">{template.header_content}</p>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Select
              value={mappingConfig.headerText?.source ?? 'name'}
              onValueChange={(val) => updateHeaderBinding({ source: val as TemplateVarSource })}
            >
              <SelectTrigger className="w-full border-border bg-muted text-foreground">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="border-border bg-popover">
                <SelectItem value="name">Name (fallback: Company → there)</SelectItem>
                <SelectItem value="first_name">First Name</SelectItem>
                <SelectItem value="company">Company</SelectItem>
                <SelectItem value="phone">Phone</SelectItem>
                <SelectItem value="fixed">Fixed Text</SelectItem>
                {importedColumnKeys.map((k) => (
                  <SelectItem key={`col:${k}`} value={`col:${k}`}>
                    Column: {k}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {mappingConfig.headerText?.source === 'fixed' ? (
              <Input
                value={mappingConfig.headerText?.fixedValue ?? ''}
                onChange={(e) => updateHeaderBinding({ fixedValue: e.target.value })}
                placeholder="Fixed header text"
                className="border-border bg-muted text-foreground"
              />
            ) : (
              <Input
                value={mappingConfig.headerText?.fallbackValue ?? ''}
                onChange={(e) => updateHeaderBinding({ fallbackValue: e.target.value })}
                placeholder="Fallback text (default: there)"
                className="border-border bg-muted text-foreground"
              />
            )}
            <Select
              value={mappingConfig.headerText?.onEmpty ?? 'fallback'}
              onValueChange={(val) => updateHeaderBinding({ onEmpty: val as EmptyVarBehavior })}
            >
              <SelectTrigger className="w-full border-border bg-muted text-foreground">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="border-border bg-popover">
                <SelectItem value="fallback">Use fallback if empty</SelectItem>
                <SelectItem value="skip">Skip row if empty</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
      )}

      {placeholders.length === 0 && !mediaHeaderType && !hasHeaderTextVar && variableButtonEntries.length === 0 ? (
        <div className="rounded-xl border border-border bg-card/50 p-6 text-center">
          <p className="text-sm text-muted-foreground">
            {t('personalize.noPreview')}
          </p>
        </div>
      ) : bodyIndices.length === 0 ? null : (
        <div className="space-y-4">
          {bodyIndices.map((varIdx) => {
            const placeholder = `{{${varIdx}}}`;
            const binding = mappingConfig.body[varIdx] ?? {
              source: 'name' as TemplateVarSource,
              onEmpty: 'fallback' as EmptyVarBehavior,
            };

            return (
              <div
                key={placeholder}
                className="rounded-xl border border-border bg-card/50 p-4"
              >
                <div className="mb-3 flex items-center justify-between gap-2">
                  <span className="inline-flex items-center rounded-md bg-primary/10 px-2 py-0.5 text-xs font-mono font-medium text-primary">
                    Body {placeholder}
                  </span>
                  <span className="text-[11px] text-muted-foreground">
                    Never sent blank (#131008 protection active)
                  </span>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div>
                    <label className="mb-1.5 block text-xs font-medium text-muted-foreground">
                      Map to column or value
                    </label>
                    <Select
                      value={binding.source}
                      onValueChange={(val) =>
                        updateBodyBinding(varIdx, { source: val as TemplateVarSource })
                      }
                    >
                      <SelectTrigger className="w-full border-border bg-muted text-foreground">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="border-border bg-popover">
                        <SelectItem value="name">Name (fallback: Company → there)</SelectItem>
                        <SelectItem value="first_name">First Name</SelectItem>
                        <SelectItem value="company">Company</SelectItem>
                        <SelectItem value="phone">Phone</SelectItem>
                        <SelectItem value="row_message">Row Message / Draft</SelectItem>
                        <SelectItem value="custom_message">UI Personalized Message</SelectItem>
                        <SelectItem value="fixed">Fixed Text</SelectItem>
                        {importedColumnKeys.map((k) => (
                          <SelectItem key={`col:${k}`} value={`col:${k}`}>
                            Column: {k}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <div>
                    <label className="mb-1.5 block text-xs font-medium text-muted-foreground">
                      {binding.source === 'fixed' ? 'Fixed text value' : 'Fallback if empty'}
                    </label>
                    {binding.source === 'fixed' ? (
                      <Input
                        value={binding.fixedValue ?? ''}
                        onChange={(e) =>
                          updateBodyBinding(varIdx, { fixedValue: e.target.value })
                        }
                        placeholder={t('personalize.enterValue')}
                        className="border-border bg-muted text-foreground placeholder:text-muted-foreground"
                      />
                    ) : (
                      <Input
                        value={binding.fallbackValue ?? ''}
                        onChange={(e) =>
                          updateBodyBinding(varIdx, { fallbackValue: e.target.value })
                        }
                        placeholder="Default: there / company"
                        className="border-border bg-muted text-foreground placeholder:text-muted-foreground"
                      />
                    )}
                  </div>

                  <div>
                    <label className="mb-1.5 block text-xs font-medium text-muted-foreground">
                      When cell is empty
                    </label>
                    <Select
                      value={binding.onEmpty ?? 'fallback'}
                      onValueChange={(val) =>
                        updateBodyBinding(varIdx, { onEmpty: val as EmptyVarBehavior })
                      }
                    >
                      <SelectTrigger className="w-full border-border bg-muted text-foreground">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="border-border bg-popover">
                        <SelectItem value="fallback">Use fallback (&quot;there&quot; / company)</SelectItem>
                        <SelectItem value="skip">Skip row with reason</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* URL & COPY_CODE button variable mappings */}
      {variableButtonEntries.length > 0 && (
        <div className="space-y-3">
          {variableButtonEntries.map(({ btn, index }) => {
            const binding = mappingConfig.buttons?.[index] ?? {
              source: 'fixed' as TemplateVarSource,
              fixedValue: btn.type === 'COPY_CODE' ? btn.example : '',
              onEmpty: 'skip' as EmptyVarBehavior,
            };
            return (
              <div
                key={`btn-${index}`}
                className="rounded-xl border border-border bg-card/50 p-4 space-y-3"
              >
                <div className="flex items-center gap-2">
                  <span className="inline-flex items-center rounded-md bg-primary/10 px-2 py-0.5 text-xs font-mono font-medium text-primary">
                    {btn.type} Button #{index + 1}
                  </span>
                  <span className="text-xs text-muted-foreground">{btn.text}</span>
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Select
                    value={binding.source}
                    onValueChange={(val) =>
                      updateButtonBinding(index, { source: val as TemplateVarSource })
                    }
                  >
                    <SelectTrigger className="w-full border-border bg-muted text-foreground">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="border-border bg-popover">
                      <SelectItem value="fixed">Fixed Text</SelectItem>
                      <SelectItem value="company">Company</SelectItem>
                      <SelectItem value="phone">Phone</SelectItem>
                      {importedColumnKeys.map((k) => (
                        <SelectItem key={`btn-col:${k}`} value={`col:${k}`}>
                          Column: {k}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Input
                    value={binding.source === 'fixed' ? (binding.fixedValue ?? '') : (binding.fallbackValue ?? '')}
                    onChange={(e) =>
                      updateButtonBinding(
                        index,
                        binding.source === 'fixed'
                          ? { fixedValue: e.target.value }
                          : { fallbackValue: e.target.value },
                      )
                    }
                    placeholder={
                      btn.type === 'COPY_CODE'
                        ? btn.example || 'Coupon code'
                        : 'URL suffix value for {{1}}'
                    }
                    className="border-border bg-muted text-foreground"
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Live Preview — first 5 final messages */}
      <div className="rounded-xl border border-border bg-card/50 p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Eye className="h-4 w-4 text-primary" />
            <p className="text-sm font-medium text-foreground">Live Preview (First 5 Final Messages)</p>
            <span className="text-xs text-muted-foreground">({previewLabel})</span>
            {loadingPreview && (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
            )}
          </div>
          {batchPreview.skippedCount > 0 && (
            <span className="text-xs text-amber-400">
              {batchPreview.skippedCount} row(s) will be skipped due to empty required params
            </span>
          )}
        </div>
        <div className="space-y-2 rounded-lg bg-[#0e1a12] p-3">
          {batchPreview.previews.map((item, i) => (
            <div
              key={`${item.phone}-${i}`}
              className="rounded-lg border border-primary/20 bg-primary/20 px-3 py-2 text-xs shadow-sm"
            >
              <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                <span className="font-medium text-foreground">
                  #{i + 1} · {item.name} ({item.phone})
                </span>
                {item.skipReason ? (
                  <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-amber-300">
                    Skipped: {item.skipReason}
                  </span>
                ) : item.freeTextMessage ? (
                  <span className="rounded bg-primary/20 px-1.5 py-0.5 text-primary">
                    24h text + template fallback
                  </span>
                ) : (
                  <span className="rounded bg-primary/20 px-1.5 py-0.5 text-primary">
                    Template ({template.language ?? 'en_US'})
                  </span>
                )}
              </div>
              <p className="whitespace-pre-wrap text-sm text-primary">
                {item.finalMessage || '(empty)'}
              </p>
            </div>
          ))}
        </div>
      </div>

      {unmappedKeys.length > 0 && (
        <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
          {t.rich('personalize.unmappedWarning', {
            keys: unmappedKeys.join(', '),
            mono: (chunks) => <span className="font-mono font-semibold">{chunks}</span>,
          })}
        </div>
      )}

      <div className="flex items-center justify-between border-t border-border pt-4">
        <Button
          variant="outline"
          onClick={onBack}
          className="border-border text-muted-foreground"
        >
          <ArrowLeft className="h-4 w-4" />
          {t('back')}
        </Button>
        <Button
          onClick={onNext}
          disabled={unmappedKeys.length > 0 || headerMediaError !== null}
          className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          {t('next')}
          <ArrowRight className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}
