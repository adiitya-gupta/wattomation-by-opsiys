import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageTemplate } from '@/types';
import { findExistingContact, isUniqueViolation } from '@/lib/contacts/dedupe';
import { chunk } from '@/lib/supabase/paged-query';
import {
  templateBodyParams,
  templateContentText,
  templateHeaderMediaUrl,
} from '@/lib/whatsapp/template-body';
import type { SendTimeParams } from '@/lib/whatsapp/template-send-builder';

export interface BroadcastSentItem {
  contactId?: string | null;
  phone: string;
  workingPhone?: string | null;
  whatsappMessageId: string;
  params?: string[] | null;
  messageParams?: SendTimeParams | null;
  /** Personalized message sent via free-text when inside an open 24h session. */
  textOverride?: string | null;
  isFreeText?: boolean;
}

export interface BroadcastMessageTrackerArgs {
  db: SupabaseClient;
  accountId: string;
  userId: string;
  templateName: string;
  templateRow: MessageTemplate | null;
}

export interface BroadcastMessageTracker {
  preloadContacts(contactIds: Array<string | null | undefined>): Promise<void>;
  recordSentMessage(item: BroadcastSentItem): Promise<boolean>;
}

/**
 * Create a per-campaign-pass tracker that persists each Meta-accepted
 * broadcast template send into `conversations` and `messages`.
 *
 * Persisting each message as soon as Meta returns `whatsapp_message_id`
 * ensures the `messages` row exists before Meta's `delivered` / `read`
 * webhook callbacks arrive (usually within 1–2s), so both Inbox thread
 * history and live delivery/read ticks stay accurate.
 */
export function createBroadcastMessageTracker(
  args: BroadcastMessageTrackerArgs
): BroadcastMessageTracker {
  const { db, accountId, userId, templateName, templateRow } = args;

  const verifiedContactIds = new Set<string>();
  const contactIdByPhone = new Map<string, string | null>();
  const conversationPromiseByContact = new Map<string, Promise<string | null>>();

  async function preloadContacts(
    contactIds: Array<string | null | undefined>
  ): Promise<void> {
    const uniqueIds = Array.from(
      new Set(
        contactIds.filter(
          (id): id is string => typeof id === 'string' && id.trim().length > 0
        )
      )
    );
    if (uniqueIds.length === 0) return;

    try {
      const validIds: string[] = [];
      for (const batch of chunk(uniqueIds)) {
        const { data: rows, error } = await db
          .from('contacts')
          .select('id')
          .eq('account_id', accountId)
          .in('id', batch);
        if (error) {
          console.error('[broadcast-messages] failed to verify contacts:', error.message);
          continue;
        }
        for (const r of (rows ?? []) as Array<{ id: string }>) {
          verifiedContactIds.add(r.id);
          validIds.push(r.id);
        }
      }

      for (const batch of chunk(validIds)) {
        const { data: convs, error } = await db
          .from('conversations')
          .select('id, contact_id')
          .eq('account_id', accountId)
          .in('contact_id', batch);
        if (error) {
          console.error('[broadcast-messages] failed to preload conversations:', error.message);
          continue;
        }
        for (const c of (convs ?? []) as Array<{ id: string; contact_id: string }>) {
          conversationPromiseByContact.set(c.contact_id, Promise.resolve(c.id));
        }
      }
    } catch (err) {
      console.error(
        '[broadcast-messages] preloadContacts error:',
        err instanceof Error ? err.message : err
      );
    }
  }

  async function resolveContactId(item: BroadcastSentItem): Promise<string | null> {
    if (item.contactId) {
      if (verifiedContactIds.has(item.contactId)) {
        return item.contactId;
      }
      const { data: owned } = await db
        .from('contacts')
        .select('id')
        .eq('id', item.contactId)
        .eq('account_id', accountId)
        .maybeSingle();
      if (owned?.id) {
        verifiedContactIds.add(owned.id);
        return owned.id;
      }
    }

    const phoneKey = item.workingPhone || item.phone;
    if (!phoneKey) return null;
    if (contactIdByPhone.has(phoneKey)) {
      return contactIdByPhone.get(phoneKey) ?? null;
    }

    let matched = await findExistingContact(db, accountId, phoneKey);
    if (!matched && item.workingPhone && item.workingPhone !== item.phone && item.phone) {
      matched = await findExistingContact(db, accountId, item.phone);
    }

    const resolvedId = matched?.id ?? null;
    contactIdByPhone.set(phoneKey, resolvedId);
    if (resolvedId) verifiedContactIds.add(resolvedId);
    return resolvedId;
  }

  async function resolveOrCreateConversation(contactId: string): Promise<string | null> {
    const existingPromise = conversationPromiseByContact.get(contactId);
    if (existingPromise) {
      return existingPromise;
    }

    const task = (async (): Promise<string | null> => {
      const { data: existingRows, error: findErr } = await db
        .from('conversations')
        .select('id')
        .eq('account_id', accountId)
        .eq('contact_id', contactId)
        .order('created_at', { ascending: true })
        .limit(1);

      if (findErr) {
        console.error('[broadcast-messages] conversation lookup failed:', findErr.message);
        return null;
      }

      if (existingRows && existingRows.length > 0) {
        return (existingRows[0] as { id: string }).id;
      }

      const { data: created, error: createErr } = await db
        .from('conversations')
        .insert({
          account_id: accountId,
          user_id: userId,
          contact_id: contactId,
        })
        .select('id')
        .single();

      if (createErr) {
        if (isUniqueViolation(createErr)) {
          const { data: raced } = await db
            .from('conversations')
            .select('id')
            .eq('account_id', accountId)
            .eq('contact_id', contactId)
            .order('created_at', { ascending: true })
            .limit(1);
          if (raced && raced.length > 0) {
            return (raced[0] as { id: string }).id;
          }
        }
        console.error('[broadcast-messages] conversation insert failed:', createErr.message);
        return null;
      }

      return (created as { id: string } | null)?.id ?? null;
    })();

    conversationPromiseByContact.set(contactId, task);
    const resolved = await task;
    if (!resolved) {
      conversationPromiseByContact.delete(contactId);
    }
    return resolved;
  }

  async function recordSentMessage(item: BroadcastSentItem): Promise<boolean> {
    if (!item.whatsappMessageId) return false;

    try {
      const contactId = await resolveContactId(item);
      if (!contactId) return false;

      const conversationId = await resolveOrCreateConversation(contactId);
      if (!conversationId) return false;

      const renderedText = item.isFreeText && item.textOverride?.trim()
        ? item.textOverride.trim()
        : templateContentText(
            templateRow,
            templateBodyParams(item.params, item.messageParams)
          );
      const mediaUrl = item.isFreeText
        ? null
        : templateHeaderMediaUrl(templateRow, item.messageParams);
      const nowIso = new Date().toISOString();

      const { error: msgErr } = await db.from('messages').upsert(
        {
          conversation_id: conversationId,
          sender_type: 'agent',
          content_type: item.isFreeText ? 'text' : 'template',
          content_text: renderedText,
          media_url: mediaUrl,
          template_name: item.isFreeText ? null : templateName,
          message_id: item.whatsappMessageId,
          status: 'sent',
        },
        { onConflict: 'conversation_id,message_id', ignoreDuplicates: true }
      );

      if (msgErr) {
        console.error(
          `[broadcast-messages] failed to persist sent broadcast message ${item.whatsappMessageId}:`,
          msgErr.message
        );
        return false;
      }

      const { error: convErr } = await db
        .from('conversations')
        .update({
          last_message_text: renderedText || `[template: ${templateName}]`,
          last_message_at: nowIso,
          updated_at: nowIso,
        })
        .eq('id', conversationId)
        .eq('account_id', accountId);

      if (convErr) {
        console.error(
          `[broadcast-messages] failed to update conversation preview for ${conversationId}:`,
          convErr.message
        );
      }

      return true;
    } catch (err) {
      console.error(
        `[broadcast-messages] unexpected error persisting message ${item.whatsappMessageId}:`,
        err instanceof Error ? err.message : err
      );
      return false;
    }
  }

  return {
    preloadContacts,
    recordSentMessage,
  };
}
