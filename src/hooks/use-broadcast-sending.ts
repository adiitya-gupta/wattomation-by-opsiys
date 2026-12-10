'use client';

import { useRef, useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import {
  BATCH_SEND_ATTEMPTS,
  batchRetryDelayMs,
} from '@/lib/broadcast-retry';
import {
  resolveAudienceContacts,
  type AudienceConfig,
  type CsvAudienceRow,
} from '@/lib/broadcast-audience';
import {
  resolveRecipientSend,
  type BroadcastTemplateMappingConfig,
} from '@/lib/broadcast-personalize';
import {
  ConsecutiveFailureTracker,
  DEFAULT_SAFE_SEND_CONFIG,
  getRandomSendDelayMs,
  type SafeSendConfig,
} from '@/lib/broadcast-safety';
import type { SendTimeParams } from '@/lib/whatsapp/template-send-builder';
import { normalizeKey } from '@/lib/contacts/dedupe';
import { fetchAllInChunks, fetchAllPages } from '@/lib/supabase/paged-query';
import { BroadcastRecipient, Contact, MessageTemplate } from '@/types';
import { getT } from '@/lib/i18n/translate';

export type {
  AudienceConfig,
  CustomFieldFilter,
  CustomFieldOperator,
} from '@/lib/broadcast-audience';

/**
 * Variable mapping — each template placeholder (by key, usually "1",
 * "2", …) is resolved at send time. `field` maps to a built-in contact
 * field (name/phone/email/company); `custom_field` maps to a
 * contact_custom_values.value row keyed by the custom_fields.id stored
 * in `value`.
 */
export type VariableMapping =
  | { type: 'static'; value: string }
  | { type: 'field'; value: string }
  | { type: 'custom_field'; value: string };

interface BroadcastPayload {
  name: string;
  template: MessageTemplate;
  audience: AudienceConfig;
  variables: Record<string, VariableMapping>;
  mappingConfig?: BroadcastTemplateMappingConfig;
  customMessageTemplate?: string;
  safeSend?: SafeSendConfig;
  /**
   * Media URL for an IMAGE/VIDEO/DOCUMENT header. Required at send
   * time for media-header templates — Meta rejects the send without
   * it. Passed through as `messageParams.headerMediaUrl`; the builder
   * falls back to the template's stored URL only when this is empty.
   */
  headerMediaUrl?: string;
}

export interface SafeSendLiveStatus {
  sent: number;
  failed: number;
  queued: number;
  waitingSeconds: number;
  consecutiveFailures: number;
  dailyRemaining: number | null;
  stoppedReason: string | null;
}

export interface TestSendPayload {
  phone: string;
  template: MessageTemplate;
  audience: AudienceConfig;
  mappingConfig: BroadcastTemplateMappingConfig;
  customMessageTemplate?: string;
}

export interface TestSendResult {
  success: boolean;
  messageId?: string;
  sentMode?: 'template' | 'text';
  error?: string;
  errorCode?: number | null;
}

interface UseBroadcastSendingReturn {
  createAndSendBroadcast: (payload: BroadcastPayload) => Promise<string>;
  sendTestMessage: (payload: TestSendPayload) => Promise<TestSendResult>;
  cancelSending: () => void;
  isProcessing: boolean;
  progress: number;
  safeStatus: SafeSendLiveStatus | null;
}

/** `broadcast_recipients` inserts are independent of the send rate. */
export const INSERT_BATCH_SIZE = 200;

export interface RecipientInsertRow {
  account_id?: string;
  broadcast_id: string;
  contact_id: string;
  status: 'pending' | 'queued' | 'failed';
  template_params: string[];
  error_message?: string | null;
  final_phone?: string | null;
  final_message?: string | null;
  source_row?: Record<string, string> | null;
  message_params?: SendTimeParams | null;
}

export interface RecipientMetadata {
  status?: 'pending' | 'queued' | 'failed';
  errorMessage?: string | null;
  finalPhone?: string | null;
  finalMessage?: string | null;
  sourceRow?: Record<string, string> | null;
  messageParams?: SendTimeParams | null;
}

/**
 * Deduplicate resolved contacts by id while preserving order, preventing
 * duplicate recipient rows within the same campaign batch.
 */
export function dedupeContactsForBroadcast(contacts: Contact[]): Contact[] {
  const seen = new Set<string>();
  const unique: Contact[] = [];
  for (const contact of contacts) {
    if (!contact?.id || seen.has(contact.id)) continue;
    seen.add(contact.id);
    unique.push(contact);
  }
  return unique;
}

export function buildRecipientInsertRows(args: {
  accountId: string;
  broadcastId: string;
  contacts: Contact[];
  paramsByContact: Map<string, string[]>;
  metadataByContact?: Map<string, RecipientMetadata>;
}): RecipientInsertRow[] {
  const uniqueContacts = dedupeContactsForBroadcast(args.contacts);
  return uniqueContacts.map((contact) => {
    const meta = args.metadataByContact?.get(contact.id);
    const base: RecipientInsertRow = {
      account_id: args.accountId,
      broadcast_id: args.broadcastId,
      contact_id: contact.id,
      status: meta?.status ?? ('pending' as const),
      template_params: args.paramsByContact.get(contact.id) ?? [],
    };
    if (meta) {
      if (meta.errorMessage !== undefined) base.error_message = meta.errorMessage;
      if (meta.finalPhone !== undefined) base.final_phone = meta.finalPhone;
      if (meta.finalMessage !== undefined) base.final_message = meta.finalMessage;
      if (meta.sourceRow !== undefined) base.source_row = meta.sourceRow;
      if (meta.messageParams !== undefined) base.message_params = meta.messageParams;
    }
    return base;
  });
}

export function isMissingAccountIdSchemaError(
  error: { code?: string | null; message?: string | null } | null | undefined,
): boolean {
  if (!error) return false;
  const msg = (error.message ?? '').toLowerCase();
  if (!msg.includes('account_id')) return false;
  return (
    error.code === 'PGRST204' ||
    error.code === '42703' ||
    msg.includes('schema cache') ||
    msg.includes('does not exist') ||
    msg.includes('could not find')
  );
}

function stripAccountId(row: RecipientInsertRow): Omit<RecipientInsertRow, 'account_id'> {
  const { account_id: _omitted, ...rest } = row;
  void _omitted;
  return rest;
}

/**
 * Insert campaign recipients in bounded PostgREST batches.
 * Falls back cleanly without `account_id` if a stale schema cache rejects it,
 * and marks the parent broadcast `failed` if any batch cannot be persisted.
 */
export async function insertRecipientBatches(args: {
  supabase: ReturnType<typeof createClient>;
  broadcastId: string;
  rows: RecipientInsertRow[];
  batchSize?: number;
  formatBatchError: (batchNumber: number, errorMessage: string) => string;
}): Promise<void> {
  const batchSize = args.batchSize ?? INSERT_BATCH_SIZE;
  let omitAccountIdFallback = false;

  for (let i = 0; i < args.rows.length; i += batchSize) {
    const rawBatch = args.rows.slice(i, i + batchSize);
    const batch = omitAccountIdFallback ? rawBatch.map(stripAccountId) : rawBatch;

    let { error: recipientError } = await args.supabase
      .from('broadcast_recipients')
      .insert(batch);

    if (recipientError && !omitAccountIdFallback && isMissingAccountIdSchemaError(recipientError)) {
      omitAccountIdFallback = true;
      const retryRes = await args.supabase
        .from('broadcast_recipients')
        .insert(rawBatch.map(stripAccountId));
      recipientError = retryRes.error;
    }

    if (recipientError) {
      await args.supabase
        .from('broadcasts')
        .update({
          status: 'failed',
          failed_count: args.rows.length,
        })
        .eq('id', args.broadcastId);
      throw new Error(
        args.formatBatchError(Math.floor(i / batchSize) + 1, recipientError.message),
      );
    }
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface BroadcastApiResult {
  phone: string;
  status: 'sent' | 'failed';
  whatsapp_message_id?: string;
  sent_mode?: 'template' | 'text';
  error?: string;
  error_code?: number | null;
}

/** contactId → (customFieldId → value). */
type CustomValueIndex = Map<string, Map<string, string>>;

/**
 * Per-contact resolution of custom-field placeholders. Static and
 * built-in-field mappings resolve synchronously; custom fields read
 * from a pre-built index to avoid N+1 queries during the send loop.
 */
export function resolveVariables(
  variables: Record<string, VariableMapping>,
  contact: Contact,
  customValues?: Map<string, string>,
): string[] {
  // Keys are typically "1","2",... — numeric-aware sort keeps
  // {{1}} before {{10}}.
  const keys = Object.keys(variables).sort((a, b) => {
    const an = Number(a);
    const bn = Number(b);
    if (Number.isFinite(an) && Number.isFinite(bn)) return an - bn;
    return a.localeCompare(b);
  });

  return keys.map((key) => {
    const v = variables[key];
    if (v.type === 'static') return v.value;

    if (v.type === 'field') {
      const fieldMap: Record<string, string | undefined> = {
        name: contact.name,
        phone: contact.phone,
        email: contact.email,
        company: contact.company,
      };
      return fieldMap[v.value] ?? '';
    }

    // custom_field
    return customValues?.get(v.value) ?? '';
  });
}

/**
 * Bulk-fetch contact_custom_values for a set of contacts. Returns an
 * index keyed by contact_id → field_id → value.
 */
async function fetchCustomValueIndex(
  supabase: ReturnType<typeof createClient>,
  contactIds: string[],
): Promise<CustomValueIndex> {
  const index: CustomValueIndex = new Map();
  const rows = await fetchAllInChunks<
    { contact_id: string; custom_field_id: string; value: string | null },
    string
  >(contactIds, (slice, from, to) =>
    supabase
      .from('contact_custom_values')
      .select('contact_id, custom_field_id, value')
      .in('contact_id', slice)
      .order('id')
      .range(from, to),
  );

  for (const row of rows) {
    const bucket = index.get(row.contact_id) ?? new Map<string, string>();
    bucket.set(row.custom_field_id, row.value ?? '');
    index.set(row.contact_id, bucket);
  }
  return index;
}

export function useBroadcastSending(): UseBroadcastSendingReturn {
  const t = getT('Broadcasts.sending');
  const { accountId } = useAuth();
  const [isProcessing, setIsProcessing] = useState(false);
  const [progress, setProgress] = useState(0);
  const [safeStatus, setSafeStatus] = useState<SafeSendLiveStatus | null>(null);
  const cancelledRef = useRef(false);

  function cancelSending() {
    cancelledRef.current = true;
  }

  async function resolveAudience(audience: AudienceConfig): Promise<Contact[]> {
    const supabase = createClient();
    return resolveAudienceContacts(supabase, audience, (rows) =>
      upsertCsvContacts(supabase, rows),
    );
  }

  /**
   * CSV uploads arrive as raw phone/name pairs, not DB rows. Before we
   * can insert broadcast_recipients (whose contact_id FKs contacts.id),
   * we need real contacts.id UUIDs. So: look up each CSV phone in the
   * caller's contacts table; insert any that don't exist; return the
   * resolved set.
   *
   * Pre-existing implementation synthesized `csv-N` strings as
   * contact_id, which failed the UUID cast on insert — every CSV
   * broadcast silently created zero recipients.
   *
   * Matching is on the normalized number throughout, so it agrees with
   * the account-wide unique index rather than colliding with it.
   */
  async function upsertCsvContacts(
    supabase: ReturnType<typeof createClient>,
    csvRows: { phone: string; name?: string }[],
  ): Promise<Contact[]> {
    if (csvRows.length === 0) return [];

    const {
      data: { session },
    } = await supabase.auth.getSession();
    const user = session?.user;
    if (!user) {
      throw new Error(t('notSignedIn'));
    }
    if (!accountId) {
      throw new Error(t('notLinkedToAccount'));
    }

    // De-duplicate within the CSV on the NORMALIZED number — the same
    // key the DB's UNIQUE (account_id, phone_normalized) index uses
    // (migration 022). Keyed on the raw string instead, "+1 555-0100"
    // and "15550100" survived as two rows and the insert below died on
    // a 23505, failing the whole broadcast.
    const uniqueByKey = new Map<string, { phone: string; name?: string }>();
    for (const row of csvRows) {
      const key = normalizeKey(row.phone);
      if (key && !uniqueByKey.has(key)) uniqueByKey.set(key, row);
    }
    const keys = [...uniqueByKey.keys()];

    // Single round-trip lookup of the contacts already in this ACCOUNT.
    // Scoping to `user_id` missed rows a teammate created on a shared
    // account, so those numbers looked new and their inserts collided
    // with the account-wide unique index.
    let existing: Contact[];
    try {
      existing = await fetchAllInChunks<Contact, string>(
        keys,
        (slice, from, to) =>
          supabase
            .from('contacts')
            .select('*')
            .eq('account_id', accountId)
            .in('phone_normalized', slice)
            .order('id')
            .range(from, to),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(t('lookupCsvContactsFailed', { error: message }));
    }

    const byKey = new Map<string, Contact>();
    for (const c of existing) {
      const key = normalizeKey(c.phone ?? '');
      if (key) byKey.set(key, c);
    }

    // Insert only missing contacts, in one batch per 200 rows (PostgREST
    // has a default payload cap — 200 keeps individual requests small).
    const missing = keys
      .filter((k) => !byKey.has(k))
      .map((k) => uniqueByKey.get(k)!)
      .map((row) => ({
        user_id: user.id,
        account_id: accountId,
        phone: row.phone,
        name: row.name ?? null,
      }));

    const INSERT_CHUNK = 200;
    for (let i = 0; i < missing.length; i += INSERT_CHUNK) {
      const chunk = missing.slice(i, i + INSERT_CHUNK);
      const { data: inserted, error: insertErr } = await supabase
        .from('contacts')
        .insert(chunk)
        .select();
      if (insertErr) {
        throw new Error(t('createCsvContactsFailed', { error: insertErr.message }));
      }
      for (const c of (inserted ?? []) as Contact[]) {
        const key = normalizeKey(c.phone ?? '');
        if (key) byKey.set(key, c);
      }
    }

    // Preserve input order so analytics roughly matches the CSV order.
    return keys
      .map((k) => byKey.get(k))
      .filter((c): c is Contact => Boolean(c));
  }

  async function createAndSendBroadcast(payload: BroadcastPayload): Promise<string> {
    setIsProcessing(true);
    setProgress(0);
    setSafeStatus(null);
    cancelledRef.current = false;

    const supabase = createClient();
    const safeConfig = payload.safeSend ?? DEFAULT_SAFE_SEND_CONFIG;

    try {
      // ── Step 0: Resolve current user ──────────────────────────────
      // broadcasts.user_id is NOT NULL + guarded by RLS
      // (auth.uid() = user_id). Without this, the INSERT below was
      // silently failing with 23502 / 42501 — the wizard would
      // no-op with no feedback.
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const user = session?.user;
      if (!user) {
        throw new Error(t('notSignedIn'));
      }
      if (!accountId) {
        throw new Error(t('notLinkedToAccount'));
      }

      // ── Step 1: Resolve audience contacts ─────────────────────────
      setProgress(5);
      const contacts = dedupeContactsForBroadcast(
        await resolveAudience(payload.audience),
      );

      if (contacts.length === 0) {
        throw new Error(t('noContactsForAudience'));
      }

      // ── Step 2: Create broadcast row ──────────────────────────────
      setProgress(10);
      const { data: broadcast, error: broadcastError } = await supabase
        .from('broadcasts')
        .insert({
          user_id: user.id,
          account_id: accountId,
          name: payload.name,
          template_name: payload.template.name,
          template_language: payload.template.language ?? 'en_US',
          template_variables: payload.variables,
          audience_filter: {
            type: payload.audience.type,
            tagIds: payload.audience.tagIds,
            customField: payload.audience.customField,
            excludeTagIds: payload.audience.excludeTagIds,
          },
          status: 'sending',
          total_recipients: contacts.length,
          sent_count: 0,
          delivered_count: 0,
          read_count: 0,
          replied_count: 0,
          failed_count: 0,
        })
        .select()
        .single();

      if (broadcastError || !broadcast) {
        throw new Error(
          t('createBroadcastFailed', {
            error: broadcastError?.message ?? t('unknownErrorLower'),
          }),
        );
      }

      // ── Step 3: Insert recipient rows ─────────────────────────────
      // Custom values, spreadsheet variables, and safe daily-limit
      // queueing are resolved BEFORE inserting so every row carries
      // full metadata (`final_phone`, `final_message`, `source_row`,
      // `message_params`) for resumability and full CSV export.
      setProgress(20);
      const customValueIndex = await fetchCustomValueIndex(
        supabase,
        contacts.map((c) => c.id),
      );

      // Compute remaining daily send quota (UTC midnight or local day start)
      const dayStart = new Date();
      dayStart.setHours(0, 0, 0, 0);
      const { count: sentTodayCount } = await supabase
        .from('broadcast_recipients')
        .select('id', { count: 'exact', head: true })
        .eq('account_id', accountId)
        .gte('sent_at', dayStart.toISOString());
      const dailyRemaining = Math.max(
        0,
        safeConfig.dailyLimit - (sentTodayCount ?? 0),
      );

      const csvByPhone = new Map<string, CsvAudienceRow>();
      for (const row of payload.audience.csvContacts ?? []) {
        const key = normalizeKey(row.phone);
        if (key && !csvByPhone.has(key)) csvByPhone.set(key, row);
      }

      const paramsByContact = new Map<string, string[]>();
      const metadataByContact = new Map<string, RecipientMetadata>();
      const freeTextByContact = new Map<string, string>();

      let queuedQuotaIdx = 0;
      let preQueuedCount = 0;

      for (const contact of contacts) {
        const phoneKey = normalizeKey(contact.phone ?? '');
        const csvRow = phoneKey ? csvByPhone.get(phoneKey) : undefined;

        if (payload.mappingConfig) {
          const mergedRow: CsvAudienceRow = {
            ...(csvRow ?? { phone: contact.phone ?? '' }),
            phone: contact.phone ?? csvRow?.phone ?? '',
            name: csvRow?.name || contact.name || contact.company || 'there',
            company: csvRow?.company || contact.company,
          };
          const resolved = resolveRecipientSend(
            payload.template,
            mergedRow,
            payload.customMessageTemplate ?? '',
            payload.mappingConfig,
          );
          paramsByContact.set(contact.id, resolved.bodyParams);
          if (resolved.freeTextMessage) {
            freeTextByContact.set(contact.id, resolved.freeTextMessage);
          }

          if (resolved.skipReason) {
            metadataByContact.set(contact.id, {
              status: 'failed',
              errorMessage: resolved.skipReason,
              finalPhone: contact.phone ?? '',
              finalMessage: resolved.finalMessage,
              sourceRow: csvRow?.rawRow ?? null,
              messageParams: null,
            });
          } else {
            const withinDailyQuota = queuedQuotaIdx < dailyRemaining;
            queuedQuotaIdx++;
            if (!withinDailyQuota) preQueuedCount++;
            metadataByContact.set(contact.id, {
              status: withinDailyQuota ? 'pending' : 'queued',
              finalPhone: contact.phone ?? '',
              finalMessage: resolved.finalMessage,
              sourceRow: csvRow?.rawRow ?? null,
              messageParams: resolved.messageParams,
            });
          }
        } else {
          const bodyParams = resolveVariables(
            payload.variables,
            contact,
            customValueIndex.get(contact.id),
          );
          paramsByContact.set(contact.id, bodyParams);
          const withinDailyQuota = queuedQuotaIdx < dailyRemaining;
          queuedQuotaIdx++;
          if (!withinDailyQuota) preQueuedCount++;
          metadataByContact.set(contact.id, {
            status: withinDailyQuota ? 'pending' : 'queued',
            finalPhone: contact.phone ?? '',
            sourceRow: csvRow?.rawRow ?? null,
          });
        }
      }

      const recipientRows = buildRecipientInsertRows({
        accountId: broadcast.account_id,
        broadcastId: broadcast.id,
        contacts,
        paramsByContact,
        metadataByContact,
      });

      await insertRecipientBatches({
        supabase,
        broadcastId: broadcast.id,
        rows: recipientRows,
        formatBatchError: (batch, error) =>
          t('insertRecipientBatchFailed', { batch, error }),
      });

      // ── Step 4: Fetch recipients back (joined contact) ────────────
      setProgress(30);
      let recipients: BroadcastRecipient[];
      try {
        recipients = await fetchAllPages<BroadcastRecipient>(
          (from, to) =>
            supabase
              .from('broadcast_recipients')
              .select('*, contact:contacts(*)')
              .eq('broadcast_id', broadcast.id)
              .order('id')
              .range(from, to),
        );
      } catch {
        throw new Error(t('fetchRecipientsFailed'));
      }

      let failedCount = recipients.filter((r) => r.status === 'failed').length;
      let sentCount = 0;
      let queuedCount = preQueuedCount;
      const sendableQueue = recipients.filter((r) => r.status === 'pending');

      const headerType = payload.template.header_type;
      const isMediaHeader =
        headerType === 'image' ||
        headerType === 'video' ||
        headerType === 'document';
      const headerMediaUrl = payload.headerMediaUrl?.trim();
      const legacyHeaderParams =
        isMediaHeader && headerMediaUrl ? { headerMediaUrl } : undefined;

      const failureTracker = new ConsecutiveFailureTracker(
        safeConfig.stopAfterConsecutiveFailures,
      );
      let stoppedReason: string | null =
        sendableQueue.length === 0 && queuedCount > 0
          ? `Daily send limit (${safeConfig.dailyLimit}) reached — remaining ${queuedCount} recipient(s) queued safely.`
          : null;

      setSafeStatus({
        sent: sentCount,
        failed: failedCount,
        queued: queuedCount,
        waitingSeconds: 0,
        consecutiveFailures: 0,
        dailyRemaining,
        stoppedReason,
      });

      for (let i = 0; i < sendableQueue.length; i++) {
        if (cancelledRef.current) {
          const restIds = sendableQueue.slice(i).map((r) => r.id);
          if (restIds.length > 0) {
            await supabase
              .from('broadcast_recipients')
              .update({ status: 'queued' })
              .in('id', restIds);
            queuedCount += restIds.length;
          }
          stoppedReason = 'Paused by operator';
          break;
        }

        const recipient = sendableQueue[i];
        const phone = recipient.final_phone || recipient.contact?.phone;
        if (!phone) {
          failedCount++;
          await supabase
            .from('broadcast_recipients')
            .update({
              status: 'failed',
              error_message: t('noPhoneOnContact'),
            })
            .eq('id', recipient.id);
          continue;
        }

        const rowMessageParams =
          (recipient.message_params as SendTimeParams | null | undefined) ??
          legacyHeaderParams;
        const rowFreeText = recipient.contact_id
          ? freeTextByContact.get(recipient.contact_id)
          : undefined;

        let apiResult: BroadcastApiResult | undefined;
        let requestErr: string | null = null;

        try {
          let data: { error?: string; results?: BroadcastApiResult[] } = {};
          for (let attempt = 1; ; attempt++) {
            const res = await fetch('/api/whatsapp/broadcast', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                mode: rowFreeText ? 'auto_session' : 'template',
                recipients: [
                  {
                    contactId: recipient.contact_id,
                    phone,
                    params: Array.isArray(recipient.template_params)
                      ? recipient.template_params
                      : [],
                    ...(rowMessageParams ? { messageParams: rowMessageParams } : {}),
                    ...(rowFreeText ? { freeTextMessage: rowFreeText } : {}),
                  },
                ],
                template_name: payload.template.name,
                template_language: payload.template.language ?? 'en_US',
              }),
            });

            data = await res.json();
            if (res.ok) break;

            const retryIn =
              attempt < BATCH_SEND_ATTEMPTS
                ? batchRetryDelayMs(res.status, res.headers.get('Retry-After'))
                : null;
            if (retryIn === null) {
              throw new Error(data.error || t('apiRequestFailed'));
            }
            await sleep(retryIn);
          }

          apiResult = data.results?.[0];
        } catch (err) {
          requestErr = err instanceof Error ? err.message : t('unknownError');
        }

        if (apiResult?.status === 'sent') {
          sentCount++;
          failureTracker.recordSuccess();
          await supabase
            .from('broadcast_recipients')
            .update({
              status: 'sent',
              sent_at: new Date().toISOString(),
              whatsapp_message_id: apiResult.whatsapp_message_id ?? null,
              error_message: null,
              error_code: null,
            })
            .eq('id', recipient.id);
        } else {
          failedCount++;
          const errMsg =
            apiResult?.error ?? requestErr ?? t('unknownError');
          const errCode = apiResult?.error_code ?? null;
          await supabase
            .from('broadcast_recipients')
            .update({
              status: 'failed',
              error_message: errMsg,
              error_code: errCode,
            })
            .eq('id', recipient.id);

          const breaker = failureTracker.recordFailure(errMsg);
          if (breaker.shouldStop) {
            const restIds = sendableQueue.slice(i + 1).map((r) => r.id);
            if (restIds.length > 0) {
              await supabase
                .from('broadcast_recipients')
                .update({ status: 'queued' })
                .in('id', restIds);
              queuedCount += restIds.length;
            }
            stoppedReason = `Stopped automatically after ${breaker.consecutiveFailures} consecutive failure(s): ${breaker.lastError}`;
            setSafeStatus({
              sent: sentCount,
              failed: failedCount,
              queued: queuedCount,
              waitingSeconds: 0,
              consecutiveFailures: breaker.consecutiveFailures,
              dailyRemaining: Math.max(0, dailyRemaining - sentCount),
              stoppedReason,
            });
            break;
          }
        }

        const processedSoFar = i + 1;
        const progressPct =
          30 +
          Math.round(
            (processedSoFar / Math.max(1, sendableQueue.length)) * 60,
          );
        setProgress(progressPct);

        setSafeStatus({
          sent: sentCount,
          failed: failedCount,
          queued: queuedCount,
          waitingSeconds: 0,
          consecutiveFailures: failureTracker.consecutiveFailures,
          dailyRemaining: Math.max(0, dailyRemaining - sentCount),
          stoppedReason,
        });

        // Random 20-40s delay between sends when another recipient follows
        if (i + 1 < sendableQueue.length && !cancelledRef.current) {
          const delayMs = getRandomSendDelayMs(
            safeConfig.minDelaySeconds,
            safeConfig.maxDelaySeconds,
          );
          let remainingSec = Math.ceil(delayMs / 1000);
          while (remainingSec > 0 && !cancelledRef.current) {
            setSafeStatus({
              sent: sentCount,
              failed: failedCount,
              queued: queuedCount,
              waitingSeconds: remainingSec,
              consecutiveFailures: failureTracker.consecutiveFailures,
              dailyRemaining: Math.max(0, dailyRemaining - sentCount),
              stoppedReason,
            });
            await sleep(1000);
            remainingSec--;
          }
        }
      }

      // ── Step 5: Finalize status ───────────────────────────────────
      setProgress(95);
      const finalStatus =
        queuedCount > 0 && sentCount === 0 && failedCount === 0
          ? 'scheduled'
          : failedCount === recipients.length && recipients.length > 0
            ? 'failed'
            : 'sent';
      await supabase
        .from('broadcasts')
        .update({ status: finalStatus })
        .eq('id', broadcast.id);

      setProgress(100);
      return broadcast.id;
    } finally {
      setIsProcessing(false);
    }
  }

  async function sendTestMessage(
    payload: TestSendPayload,
  ): Promise<TestSendResult> {
    const sampleRow: CsvAudienceRow =
      payload.audience.type === 'csv' && payload.audience.csvContacts?.length
        ? { ...payload.audience.csvContacts[0], phone: payload.phone }
        : {
            phone: payload.phone,
            name: 'Test Lead',
            company: 'OPSIYS',
          };

    const resolved = resolveRecipientSend(
      payload.template,
      sampleRow,
      payload.customMessageTemplate ?? '',
      payload.mappingConfig,
    );

    if (resolved.skipReason) {
      return { success: false, error: resolved.skipReason };
    }

    try {
      const res = await fetch('/api/whatsapp/broadcast', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'template',
          recipients: [
            {
              phone: payload.phone,
              params: resolved.bodyParams,
              messageParams: resolved.messageParams,
            },
          ],
          template_name: payload.template.name,
          template_language: payload.template.language ?? 'en_US',
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        return {
          success: false,
          error: json?.error ?? `HTTP ${res.status}`,
        };
      }
      const first = json?.results?.[0] as BroadcastApiResult | undefined;
      if (!first || first.status !== 'sent') {
        return {
          success: false,
          error: first?.error ?? 'Test send failed',
          errorCode: first?.error_code ?? null,
        };
      }
      return {
        success: true,
        messageId: first.whatsapp_message_id,
        sentMode: first.sent_mode ?? 'template',
      };
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : 'Test send failed',
      };
    }
  }

  return {
    createAndSendBroadcast,
    sendTestMessage,
    cancelSending,
    isProcessing,
    progress,
    safeStatus,
  };
}
