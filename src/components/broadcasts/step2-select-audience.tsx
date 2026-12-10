'use client';

import { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { createClient } from '@/lib/supabase/client';
import {
  countAudience,
  type AudienceConfig,
  type AudienceType,
  type CustomFieldFilter,
  type CustomFieldOperator,
} from '@/lib/broadcast-audience';
import {
  detectColumnMapping,
  loadSavedColumnMapping,
  parseSpreadsheetFile,
  processSpreadsheetRows,
  saveColumnMapping,
  type ColumnMapping,
  type ParsedSpreadsheet,
  type ProcessedImportResult,
} from '@/lib/broadcast-import';
import { CustomField, Tag } from '@/types';
import { Button } from '@/components/ui/button';
import { toast } from 'sonner';
import {
  Users,
  Tags,
  Filter,
  Upload,
  FileText,
  Loader2,
  ArrowRight,
  ArrowLeft,
  X,
  AlertTriangle,
  CheckCircle2,
  PhoneOff,
} from 'lucide-react';
import { useTranslations } from 'next-intl';

const CC_STORAGE_KEY = 'wattomation:bulk_default_cc:v1';

function loadInitialCountryCode(): string {
  if (typeof window === 'undefined' || !window.localStorage) return '971';
  try {
    return window.localStorage.getItem(CC_STORAGE_KEY) ?? '971';
  } catch {
    return '971';
  }
}

interface Step2Props {
  audience: AudienceConfig;
  onUpdate: (audience: AudienceConfig) => void;
  onNext: () => void;
  onBack: () => void;
}

export function Step2SelectAudience({
  audience,
  onUpdate,
  onNext,
  onBack,
}: Step2Props) {
  const t = useTranslations('Broadcasts.wizard');

  const OPERATOR_OPTIONS = useMemo<{ value: CustomFieldOperator; label: string }[]>(() => [
    { value: 'is', label: t('selectAudience.operatorIs') },
    { value: 'is_not', label: t('selectAudience.operatorIsNot') },
    { value: 'contains', label: t('selectAudience.operatorContains') },
  ], [t]);

  const audienceOptions = useMemo<{
    type: AudienceType;
    label: string;
    description: string;
    icon: typeof Users;
  }[]>(() => [
    {
      type: 'all',
      label: t('selectAudience.method.all'),
      description: t('selectAudience.allDescLoading'),
      icon: Users,
    },
    {
      type: 'tags',
      label: t('selectAudience.method.tags'),
      description: t('selectAudience.tagDesc'),
      icon: Tags,
    },
    {
      type: 'custom_field',
      label: t('selectAudience.method.customField'),
      description: t('selectAudience.customFieldDesc'),
      icon: Filter,
    },
    {
      type: 'csv',
      label: t('selectAudience.method.csv'),
      description: t('selectAudience.csvDesc'),
      icon: Upload,
    },
  ], [t]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [customFields, setCustomFields] = useState<CustomField[]>([]);
  const [loadingTags, setLoadingTags] = useState(false);
  const [loadingFields, setLoadingFields] = useState(false);
  const [estimatedCount, setEstimatedCount] = useState<number | null>(null);
  const [loadingCount, setLoadingCount] = useState(false);
  // The picked file's name, shown back to the user. The parsed rows
  // themselves live on `audience.csvContacts` (owned by the wizard) so
  // they survive stepping forward and back.
  const [pickedCsvName, setPickedCsvName] = useState<string | null>(null);
  const [parsedSheet, setParsedSheet] = useState<ParsedSpreadsheet | null>(null);
  const [columnMapping, setColumnMapping] = useState<ColumnMapping | null>(null);
  const [defaultCountryCode, setDefaultCountryCode] = useState<string>(() =>
    loadInitialCountryCode(),
  );
  const [allowLandlines, setAllowLandlines] = useState(false);
  const [importSummary, setImportSummary] = useState<ProcessedImportResult | null>(null);
  const [showExcludedDetails, setShowExcludedDetails] = useState(false);
  const csvInputRef = useRef<HTMLInputElement>(null);

  const csvCount = audience.csvContacts?.length ?? 0;
  // Only meaningful while the rows it produced are still in play —
  // picking another audience type wipes `csvContacts`.
  const csvFileName = (csvCount > 0 || parsedSheet) ? pickedCsvName : null;

  // Tags are used both by the primary "Filter by Tags" audience type
  // AND by the exclude-list below — so always load once on mount.
  useEffect(() => {
    async function fetchTags() {
      setLoadingTags(true);
      try {
        const supabase = createClient();
        const { data } = await supabase.from('tags').select('*').order('name');
        setTags(data ?? []);
      } finally {
        setLoadingTags(false);
      }
    }
    fetchTags();
  }, []);

  // Lazy-load custom fields only when that audience type is active.
  useEffect(() => {
    if (audience.type !== 'custom_field') return;
    async function fetchFields() {
      setLoadingFields(true);
      try {
        const supabase = createClient();
        const { data } = await supabase
          .from('custom_fields')
          .select('*')
          .order('field_name');
        setCustomFields(data ?? []);
      } finally {
        setLoadingFields(false);
      }
    }
    fetchFields();
  }, [audience.type]);

  const fetchEstimatedCount = useCallback(async () => {
    setLoadingCount(true);
    try {
      setEstimatedCount(
        await countAudience(createClient(), {
          type: audience.type,
          tagIds: audience.tagIds,
          customField: audience.customField,
          csvContacts: audience.csvContacts,
          excludeTagIds: audience.excludeTagIds,
        }),
      );
    } catch {
      setEstimatedCount(null);
    } finally {
      setLoadingCount(false);
    }
  }, [
    audience.type,
    audience.tagIds,
    audience.customField,
    audience.csvContacts,
    audience.excludeTagIds,
  ]);

  useEffect(() => {
    fetchEstimatedCount();
  }, [fetchEstimatedCount]);

  const applyProcessedImport = useCallback(
    (
      sheet: ParsedSpreadsheet,
      mapping: ColumnMapping,
      cc: string,
      includeLandlines: boolean,
    ) => {
      const processed = processSpreadsheetRows(sheet, {
        mapping,
        defaultCountryCode: cc,
        allowLandlines: includeLandlines,
      });
      setImportSummary(processed);
      onUpdate({ ...audience, type: 'csv', csvContacts: processed.contacts });
      return processed;
    },
    [audience, onUpdate],
  );

  async function handleCsvChange(e: React.ChangeEvent<HTMLInputElement>) {
    const selected = e.target.files?.[0];
    if (!selected) return;

    try {
      const isXlsx = selected.name.toLowerCase().endsWith('.xlsx');
      const sheet = await parseSpreadsheetFile({
        fileName: selected.name,
        buffer: isXlsx ? await selected.arrayBuffer() : undefined,
        text: isXlsx ? undefined : await selected.text(),
      });

      if (sheet.headers.length === 0 || sheet.rows.length === 0) {
        toast.error(t('selectAudience.errorCsvParse'));
        e.target.value = '';
        setPickedCsvName(null);
        setParsedSheet(null);
        setImportSummary(null);
        onUpdate({ ...audience, csvContacts: undefined });
        return;
      }

      const initialMapping =
        loadSavedColumnMapping(sheet.headers) ?? detectColumnMapping(sheet.headers);

      setParsedSheet(sheet);
      setColumnMapping(initialMapping);
      setPickedCsvName(selected.name);

      const processed = applyProcessedImport(
        sheet,
        initialMapping,
        defaultCountryCode,
        allowLandlines,
      );

      if (!initialMapping.phoneColumn) {
        toast.warning('No phone column auto-detected — choose one in Column Mapping below.');
      } else if (processed.contacts.length === 0) {
        toast.warning('No valid WhatsApp numbers found — check country code or column mapping.');
      } else if (processed.nonWhatsAppCount > 0 || processed.duplicates > 0) {
        toast.info(
          `Loaded ${processed.contacts.length} valid leads (${processed.nonWhatsAppCount} landline/service excluded, ${processed.duplicates} duplicate(s) removed).`,
        );
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('selectAudience.errorCsvParse'));
      e.target.value = '';
    }
  }

  function handleMappingFieldChange(
    field: keyof ColumnMapping,
    header: string,
  ) {
    if (!parsedSheet || !columnMapping) return;
    const next: ColumnMapping = {
      ...columnMapping,
      [field]: header || null,
    };
    setColumnMapping(next);
    saveColumnMapping(parsedSheet.headers, next);
    applyProcessedImport(parsedSheet, next, defaultCountryCode, allowLandlines);
  }

  function handleCountryCodeChange(cc: string) {
    const cleaned = cc.replace(/[^\d]/g, '').slice(0, 4);
    setDefaultCountryCode(cleaned);
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        window.localStorage.setItem(CC_STORAGE_KEY, cleaned);
      } catch {
        // ignore
      }
    }
    if (parsedSheet && columnMapping) {
      applyProcessedImport(parsedSheet, columnMapping, cleaned, allowLandlines);
    }
  }

  function handleAllowLandlinesToggle(checked: boolean) {
    setAllowLandlines(checked);
    if (parsedSheet && columnMapping) {
      applyProcessedImport(parsedSheet, columnMapping, defaultCountryCode, checked);
    }
  }

  function toggleTag(tagId: string) {
    const current = audience.tagIds ?? [];
    const updated = current.includes(tagId)
      ? current.filter((id) => id !== tagId)
      : [...current, tagId];
    onUpdate({ ...audience, tagIds: updated });
  }

  function toggleExcludeTag(tagId: string) {
    const current = audience.excludeTagIds ?? [];
    const updated = current.includes(tagId)
      ? current.filter((id) => id !== tagId)
      : [...current, tagId];
    onUpdate({ ...audience, excludeTagIds: updated });
  }

  function updateCustomField(patch: Partial<CustomFieldFilter>) {
    const prev = audience.customField ?? {
      fieldId: '',
      operator: 'is' as CustomFieldOperator,
      value: '',
    };
    onUpdate({ ...audience, customField: { ...prev, ...patch } });
  }

  const isValid =
    audience.type === 'all' ||
    (audience.type === 'tags' && audience.tagIds && audience.tagIds.length > 0) ||
    (audience.type === 'custom_field' &&
      !!audience.customField?.fieldId &&
      audience.customField.value.length > 0) ||
    (audience.type === 'csv' &&
      audience.csvContacts &&
      audience.csvContacts.length > 0);

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-foreground">{t('selectAudience.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('selectAudience.subtitle')}
        </p>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {audienceOptions.map((option: { type: AudienceType; label: string; description: string; icon: typeof Users }) => {
          const isSelected = audience.type === option.type;
          const Icon = option.icon;
          return (
            <button
              key={option.type}
              onClick={() =>
                onUpdate({
                  ...audience,
                  type: option.type,
                  // Wipe shape fields from other types to avoid stale
                  // config leaking across selections.
                  tagIds: option.type === 'tags' ? audience.tagIds : undefined,
                  customField:
                    option.type === 'custom_field'
                      ? audience.customField
                      : undefined,
                  csvContacts:
                    option.type === 'csv' ? audience.csvContacts : undefined,
                })
              }
              className={`flex items-start gap-3 rounded-xl border p-4 text-left transition-all ${
                isSelected
                  ? 'border-primary bg-primary/5 ring-1 ring-primary/30'
                  : 'border-border bg-card/50 hover:border-border'
              }`}
            >
              <div
                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${
                  isSelected
                    ? 'bg-primary/10 text-primary'
                    : 'bg-muted text-muted-foreground'
                }`}
              >
                <Icon className="h-4 w-4" />
              </div>
              <div>
                <p className="text-sm font-medium text-foreground">{option.label}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {option.description}
                </p>
              </div>
            </button>
          );
        })}
      </div>

      {audience.type === 'tags' && (
        <div className="rounded-xl border border-border bg-card/50 p-4">
          <p className="mb-3 text-sm font-medium text-foreground">{t('selectAudience.selectTags')}</p>
          {loadingTags ? (
            <Loader2 className="h-5 w-5 animate-spin text-primary" />
          ) : tags.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {t('selectAudience.noTagsFound')}
            </p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {tags.map((tag) => {
                const isSelected = audience.tagIds?.includes(tag.id);
                return (
                  <button
                    key={tag.id}
                    onClick={() => toggleTag(tag.id)}
                    className={`inline-flex items-center rounded-full border px-3 py-1 text-xs font-medium transition-all ${
                      isSelected
                        ? 'border-primary/30 bg-primary/10 text-primary'
                        : 'border-border bg-muted text-muted-foreground hover:border-border'
                    }`}
                  >
                    <span
                      className="mr-1.5 h-2 w-2 rounded-full"
                      style={{ backgroundColor: tag.color }}
                    />
                    {tag.name}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {audience.type === 'custom_field' && (
        <div className="space-y-3 rounded-xl border border-border bg-card/50 p-4">
          <p className="text-sm font-medium text-foreground">{t('selectAudience.method.customField')}</p>
          {loadingFields ? (
            <Loader2 className="h-5 w-5 animate-spin text-primary" />
          ) : customFields.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {t('selectAudience.errorLoadFields')}
            </p>
          ) : (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_140px_minmax(0,1fr)]">
              <select
                value={audience.customField?.fieldId ?? ''}
                onChange={(e) => updateCustomField({ fieldId: e.target.value })}
                className="h-9 rounded-lg border border-border bg-muted px-2.5 text-sm text-foreground outline-none focus:border-primary focus:ring-1 focus:ring-primary"
              >
                <option value="">{t('selectAudience.selectField')}</option>
                {customFields.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.field_name}
                  </option>
                ))}
              </select>
              <select
                value={audience.customField?.operator ?? 'is'}
                onChange={(e) =>
                  updateCustomField({
                    operator: e.target.value as CustomFieldOperator,
                  })
                }
                className="h-9 rounded-lg border border-border bg-muted px-2.5 text-sm text-foreground outline-none focus:border-primary focus:ring-1 focus:ring-primary"
              >
                {OPERATOR_OPTIONS.map((op: { value: CustomFieldOperator; label: string }) => (
                  <option key={op.value} value={op.value}>
                    {op.label}
                  </option>
                ))}
              </select>
              <input
                type="text"
                value={audience.customField?.value ?? ''}
                onChange={(e) => updateCustomField({ value: e.target.value })}
                placeholder={t('selectAudience.valuePlaceholder')}
                className="h-9 rounded-lg border border-border bg-muted px-2.5 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-primary focus:ring-1 focus:ring-primary"
              />
            </div>
          )}
        </div>
      )}

      {audience.type === 'csv' && (
        <div className="space-y-4 rounded-xl border border-border bg-card/50 p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="text-sm font-medium text-foreground">
                Upload CSV or Excel (.xlsx)
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Smart header detection matches phone/WhatsApp, name/contact, company, message, and keeps extra columns as variables.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <label
                htmlFor="bulk-default-cc"
                className="text-xs font-medium text-muted-foreground whitespace-nowrap"
              >
                Default Country Code
              </label>
              <select
                value={defaultCountryCode === '971' || defaultCountryCode === '91' || defaultCountryCode === '' ? defaultCountryCode : 'custom'}
                onChange={(e) => {
                  const v = e.target.value;
                  if (v !== 'custom') handleCountryCodeChange(v);
                }}
                className="h-8 rounded-lg border border-border bg-muted px-2 text-xs text-foreground outline-none focus:border-primary"
              >
                <option value="971">UAE (+971)</option>
                <option value="91">India (+91)</option>
                <option value="">None (already +E.164)</option>
                <option value="custom">Custom...</option>
              </select>
              <input
                id="bulk-default-cc"
                type="text"
                value={defaultCountryCode}
                onChange={(e) => handleCountryCodeChange(e.target.value)}
                placeholder="971"
                aria-label="Default country code digits"
                className="h-8 w-16 rounded-lg border border-border bg-muted px-2 text-xs text-foreground outline-none focus:border-primary"
              />
            </div>
          </div>

          <button
            type="button"
            onClick={() => csvInputRef.current?.click()}
            className="group flex w-full flex-col items-center gap-2 rounded-lg border border-dashed border-border bg-muted/40 px-4 py-6 text-center transition-colors hover:border-primary/40 hover:bg-muted/70"
          >
            <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-muted text-muted-foreground group-hover:text-foreground">
              {csvFileName ? (
                <FileText className="h-5 w-5" />
              ) : (
                <Upload className="h-5 w-5" />
              )}
            </div>
            <p className="text-sm text-foreground">
              {csvFileName ?? 'Click to upload CSV or XLSX file'}
            </p>
            {csvCount > 0 && (
              <p className="text-xs text-primary">
                {t('selectAudience.csvContactsFound', { count: csvCount })}
              </p>
            )}
          </button>

          <input
            ref={csvInputRef}
            type="file"
            accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            onChange={handleCsvChange}
            className="hidden"
          />

          {parsedSheet && columnMapping && importSummary && (
            <div className="space-y-4 border-t border-border pt-4">
              <div>
                <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Column Mapping Preview (remembered automatically)
                </p>
                <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  {(
                    [
                      { key: 'phoneColumn', label: 'Phone (required)', required: true },
                      { key: 'nameColumn', label: 'Name (fallback: Company → there)', required: false },
                      { key: 'companyColumn', label: 'Company', required: false },
                      { key: 'messageColumn', label: 'Message / Draft', required: false },
                    ] as const
                  ).map(({ key, label, required }) => (
                    <div key={key} className="space-y-1">
                      <label className="text-[11px] font-medium text-muted-foreground">
                        {label}
                      </label>
                      <select
                        value={columnMapping[key] ?? ''}
                        onChange={(e) => handleMappingFieldChange(key, e.target.value)}
                        className="h-8 w-full rounded-lg border border-border bg-muted px-2 text-xs text-foreground outline-none focus:border-primary"
                      >
                        <option value="">
                          {required ? '-- Select phone column --' : '-- None --'}
                        </option>
                        {parsedSheet.headers.map((header) => (
                          <option key={header} value={header}>
                            {header}
                          </option>
                        ))}
                      </select>
                    </div>
                  ))}
                </div>
              </div>

              {/* Available extra variables */}
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                <span className="text-muted-foreground">Available variables:</span>
                <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                  {'{name}'}
                </span>
                <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                  {'{first_name}'}
                </span>
                <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                  {'{company}'}
                </span>
                {importSummary.variableKeys
                  .filter((v) => !['name', 'first_name', 'company'].includes(v.key))
                  .map((v) => (
                    <span
                      key={v.key}
                      className="rounded bg-primary/10 px-1.5 py-0.5 font-mono text-[11px] text-primary"
                      title={`Column: ${v.header}`}
                    >
                      {`{${v.key}}`}
                    </span>
                  ))}
              </div>

              {/* Cleaning & validation stats */}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="inline-flex items-center gap-1 text-emerald-400">
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    {importSummary.contacts.length} ready
                  </span>
                  {importSummary.nonWhatsAppCount > 0 && (
                    <span className="inline-flex items-center gap-1 text-amber-400">
                      <PhoneOff className="h-3.5 w-3.5" />
                      {importSummary.nonWhatsAppCount} landline/service excluded
                    </span>
                  )}
                  {importSummary.duplicates > 0 && (
                    <span className="text-muted-foreground">
                      {importSummary.duplicates} duplicate(s) removed
                    </span>
                  )}
                  {importSummary.invalid - importSummary.nonWhatsAppCount > 0 && (
                    <span className="inline-flex items-center gap-1 text-red-400">
                      <AlertTriangle className="h-3.5 w-3.5" />
                      {importSummary.invalid - importSummary.nonWhatsAppCount} invalid E.164
                    </span>
                  )}
                </div>

                {importSummary.excludedRows.length > 0 && (
                  <div className="flex items-center gap-3">
                    {importSummary.nonWhatsAppCount > 0 && (
                      <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground">
                        <input
                          type="checkbox"
                          checked={allowLandlines}
                          onChange={(e) => handleAllowLandlinesToggle(e.target.checked)}
                          className="rounded border-border"
                        />
                        Include flagged landlines
                      </label>
                    )}
                    <button
                      type="button"
                      onClick={() => setShowExcludedDetails((prev) => !prev)}
                      className="text-[11px] font-medium text-primary hover:underline"
                    >
                      {showExcludedDetails
                        ? 'Hide excluded reasons'
                        : `View excluded (${importSummary.excludedRows.length})`}
                    </button>
                  </div>
                )}
              </div>

              {showExcludedDetails && importSummary.excludedRows.length > 0 && (
                <div className="max-h-40 overflow-y-auto rounded-lg border border-border bg-background/60 p-2 text-xs">
                  {importSummary.excludedRows.slice(0, 50).map((ex) => (
                    <div
                      key={`${ex.rowNumber}-${ex.rawPhone}`}
                      className="flex items-center justify-between gap-2 border-b border-border/50 py-1 last:border-none"
                    >
                      <span className="truncate font-mono text-[11px] text-foreground">
                        Row {ex.rowNumber}: {ex.rawPhone || '(empty)'} ({ex.name})
                      </span>
                      <span className="shrink-0 text-[11px] text-amber-400">
                        {ex.reason}
                      </span>
                    </div>
                  ))}
                  {importSummary.excludedRows.length > 50 && (
                    <p className="pt-1 text-[11px] text-muted-foreground">
                      Showing first 50 of {importSummary.excludedRows.length} excluded rows.
                    </p>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Exclude list — applies regardless of audience type */}
      <div className="rounded-xl border border-border bg-card/50 p-4">
        <div className="mb-3 flex items-center gap-2">
          <X className="h-4 w-4 text-red-400" />
          <p className="text-sm font-medium text-foreground">
            {t('selectAudience.excludeTags')}
          </p>
        </div>
        {tags.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('selectAudience.noTagsFound')}</p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {tags.map((tag) => {
              const isExcluded = audience.excludeTagIds?.includes(tag.id);
              return (
                <button
                  key={tag.id}
                  onClick={() => toggleExcludeTag(tag.id)}
                  className={`inline-flex items-center rounded-full border px-3 py-1 text-xs font-medium transition-all ${
                    isExcluded
                      ? 'border-red-500/30 bg-red-500/10 text-red-300'
                      : 'border-border bg-muted text-muted-foreground hover:border-border'
                  }`}
                >
                  <span
                    className="mr-1.5 h-2 w-2 rounded-full"
                    style={{ backgroundColor: tag.color }}
                  />
                  {tag.name}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Audience Summary */}
      <div className="rounded-xl border border-border bg-card/50 p-4">
        <p className="mb-2 text-sm font-medium text-foreground">{t('selectAudience.audienceSummary')}</p>
        {loadingCount ? (
          <div className="flex items-center gap-2">
            <Loader2 className="h-4 w-4 animate-spin text-primary" />
            <span className="text-xs text-muted-foreground">{t('selectAudience.calculating')}</span>
          </div>
        ) : estimatedCount !== null ? (
          <div className="flex items-center gap-2">
            <Users className="h-4 w-4 text-primary" />
            <span className="text-sm text-foreground">
              {estimatedCount.toLocaleString()}
            </span>
            <span className="text-xs text-muted-foreground">{t('selectAudience.estimatedRecipients')}</span>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            {t('selectAudience.selectTypeForEstimate')}
          </p>
        )}
      </div>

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
          disabled={!isValid}
          className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          {t('next')}
          <ArrowRight className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}
