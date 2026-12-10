'use client';

import { useEffect, useState } from 'react';
import { countAudience, type AudienceConfig } from '@/lib/broadcast-audience';
import type { SafeSendConfig } from '@/lib/broadcast-safety';
import type { SafeSendLiveStatus, TestSendResult } from '@/hooks/use-broadcast-sending';
import { createClient } from '@/lib/supabase/client';
import { MessageTemplate } from '@/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import {
  ArrowLeft,
  Send,
  Loader2,
  Users,
  Save,
  ShieldCheck,
  TestTube2,
  AlertTriangle,
  CheckCircle2,
  PauseCircle,
} from 'lucide-react';
import { useTranslations } from 'next-intl';

interface Step4Props {
  name: string;
  onNameChange: (name: string) => void;
  template: MessageTemplate;
  audience: AudienceConfig;
  safeSend: SafeSendConfig;
  onSafeSendChange: (config: SafeSendConfig) => void;
  onTestSend: (phone: string) => Promise<TestSendResult>;
  onCancelSending: () => void;
  safeStatus: SafeSendLiveStatus | null;
  onSend: () => void;
  onSaveDraft?: () => void;
  onBack: () => void;
  isProcessing: boolean;
  progress: number;
}

export function Step4ScheduleSend({
  name,
  onNameChange,
  template,
  audience,
  safeSend,
  onSafeSendChange,
  onTestSend,
  onCancelSending,
  safeStatus,
  onSend,
  onSaveDraft,
  onBack,
  isProcessing,
  progress,
}: Step4Props) {
  const t = useTranslations('Broadcasts.wizard');
  const [showConfirm, setShowConfirm] = useState(false);
  const [estimatedReach, setEstimatedReach] = useState<number>(0);
  const [loadingReach, setLoadingReach] = useState(true);
  const [testPhone, setTestPhone] = useState('');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestSendResult | null>(null);

  useEffect(() => {
    async function calculateReach() {
      setLoadingReach(true);
      try {
        setEstimatedReach((await countAudience(createClient(), audience)) ?? 0);
      } catch {
        setEstimatedReach(0);
      } finally {
        setLoadingReach(false);
      }
    }

    calculateReach();
  }, [audience]);

  const audienceLabel =
    audience.type === 'all'
      ? t('scheduleSend.audienceAll')
      : audience.type === 'tags'
        ? t('scheduleSend.audienceTags')
        : audience.type === 'csv'
          ? t('scheduleSend.audienceCsv')
          : t('scheduleSend.audienceField');

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-foreground">{t('scheduleSend.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('scheduleSend.subtitle')}
        </p>
      </div>

      {/* Broadcast Name */}
      <div>
        <label className="mb-1.5 block text-sm font-medium text-foreground">{t('scheduleSend.broadcastName')}</label>
        <Input
          value={name}
          onChange={(e) => onNameChange(e.target.value)}
          placeholder={t('scheduleSend.broadcastNamePlaceholder')}
          className="border-border bg-muted text-foreground placeholder:text-muted-foreground"
        />
      </div>

      {/* Summary Card */}
      <div className="rounded-xl border border-border bg-card/50 p-4 space-y-3">
        <p className="text-sm font-medium text-foreground">{t('scheduleSend.summary')}</p>
        <div className="grid grid-cols-2 gap-3 text-sm">
          <div>
            <p className="text-xs text-muted-foreground">{t('scheduleSend.template')}</p>
            <p className="text-foreground">{template.name}</p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">{t('scheduleSend.audience')}</p>
            <p className="text-foreground">{audienceLabel}</p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">{t('scheduleSend.estimatedReach')}</p>
            <div className="flex items-center gap-1.5">
              {loadingReach ? (
                <Loader2 className="h-3 w-3 animate-spin text-primary" />
              ) : (
                <>
                  <Users className="h-3.5 w-3.5 text-primary" />
                  <p className="font-medium text-foreground">{estimatedReach.toLocaleString()}</p>
                </>
              )}
            </div>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">{t('scheduleSend.language')}</p>
            <p className="text-foreground">{template.language ?? 'en_US'}</p>
          </div>
        </div>
      </div>

      {/* Safe Sending Controls */}
      <div className="rounded-xl border border-border bg-card/50 p-4 space-y-3">
        <div className="flex items-center gap-2">
          <ShieldCheck className="h-4 w-4 text-primary" />
          <p className="text-sm font-medium text-foreground">Safe Sending Limits</p>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div>
            <label className="mb-1 block text-xs text-muted-foreground">
              Daily send limit (remainder queued)
            </label>
            <Input
              type="number"
              min={1}
              max={1000}
              value={safeSend.dailyLimit}
              onChange={(e) =>
                onSafeSendChange({
                  ...safeSend,
                  dailyLimit: Math.max(1, Number(e.target.value) || 15),
                })
              }
              disabled={isProcessing}
              className="h-8 border-border bg-muted text-sm text-foreground"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs text-muted-foreground">
              Min delay between sends (sec)
            </label>
            <Input
              type="number"
              min={0}
              max={300}
              value={safeSend.minDelaySeconds}
              onChange={(e) =>
                onSafeSendChange({
                  ...safeSend,
                  minDelaySeconds: Math.max(0, Number(e.target.value) || 0),
                })
              }
              disabled={isProcessing}
              className="h-8 border-border bg-muted text-sm text-foreground"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs text-muted-foreground">
              Max delay between sends (sec)
            </label>
            <Input
              type="number"
              min={0}
              max={300}
              value={safeSend.maxDelaySeconds}
              onChange={(e) =>
                onSafeSendChange({
                  ...safeSend,
                  maxDelaySeconds: Math.max(
                    safeSend.minDelaySeconds,
                    Number(e.target.value) || 0,
                  ),
                })
              }
              disabled={isProcessing}
              className="h-8 border-border bg-muted text-sm text-foreground"
            />
          </div>
        </div>
        <p className="text-xs text-muted-foreground">
          Sends automatically stop if {safeSend.stopAfterConsecutiveFailures} sends in a row fail so Meta limits are protected.
        </p>
      </div>

      {/* Test Send to Own Number */}
      <div className="rounded-xl border border-border bg-card/50 p-4 space-y-3">
        <div className="flex items-center gap-2">
          <TestTube2 className="h-4 w-4 text-primary" />
          <p className="text-sm font-medium text-foreground">Test Send to My Own Number</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            type="text"
            value={testPhone}
            onChange={(e) => setTestPhone(e.target.value)}
            placeholder="+971501234567"
            disabled={testing || isProcessing}
            className="max-w-xs border-border bg-muted text-sm text-foreground placeholder:text-muted-foreground"
          />
          <Button
            type="button"
            variant="outline"
            disabled={!testPhone.trim() || testing || isProcessing}
            onClick={async () => {
              setTesting(true);
              setTestResult(null);
              const res = await onTestSend(testPhone.trim());
              setTestResult(res);
              setTesting(false);
            }}
            className="border-border text-foreground"
          >
            {testing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
            Test send to my own number
          </Button>
        </div>
        {testResult && (
          <div
            className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-xs ${
              testResult.success
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                : 'border-red-500/30 bg-red-500/10 text-red-300'
            }`}
          >
            {testResult.success ? (
              <>
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
                <span>
                  Test sent via {testResult.sentMode ?? 'template'}! WhatsApp ID:{' '}
                  <span className="font-mono">{testResult.messageId}</span>
                </span>
              </>
            ) : (
              <>
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>
                  Test failed{testResult.errorCode ? ` (Meta #${testResult.errorCode})` : ''}:{' '}
                  {testResult.error}
                </span>
              </>
            )}
          </div>
        )}
      </div>

      {/* Processing overlay */}
      {(isProcessing || safeStatus?.stoppedReason) && (
        <div className="rounded-xl border border-primary/20 bg-primary/5 p-4 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {isProcessing && <Loader2 className="h-4 w-4 animate-spin text-primary" />}
              <p className="text-sm font-medium text-foreground">
                {safeStatus?.stoppedReason
                  ? safeStatus.stoppedReason
                  : safeStatus && safeStatus.waitingSeconds > 0
                    ? `Safe pacing: waiting ${safeStatus.waitingSeconds}s before next send...`
                    : t('scheduleSend.sending')}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-primary">{progress}%</span>
              {isProcessing && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={onCancelSending}
                  className="h-7 border-border text-xs text-muted-foreground"
                >
                  <PauseCircle className="h-3.5 w-3.5" />
                  Pause &amp; Queue Rest
                </Button>
              )}
            </div>
          </div>
          <div className="h-1.5 w-full rounded-full bg-muted">
            <div
              className="h-1.5 rounded-full bg-primary transition-all duration-300"
              style={{ width: `${progress}%` }}
            />
          </div>
          {safeStatus && (
            <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
              <span className="text-emerald-400">Sent: {safeStatus.sent}</span>
              <span className="text-red-400">Failed: {safeStatus.failed}</span>
              <span className="text-amber-400">Queued: {safeStatus.queued}</span>
              {safeStatus.dailyRemaining !== null && (
                <span>Daily quota left: {safeStatus.dailyRemaining}</span>
              )}
            </div>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4">
        <Button
          variant="outline"
          onClick={onBack}
          disabled={isProcessing}
          className="border-border text-muted-foreground"
        >
          <ArrowLeft className="h-4 w-4" />
          {t('back')}
        </Button>

        <div className="flex items-center gap-2">
          {onSaveDraft && (
            <Button
              variant="outline"
              onClick={onSaveDraft}
              disabled={!name.trim() || isProcessing}
              className="border-border text-muted-foreground hover:bg-muted disabled:opacity-50"
            >
              <Save className="h-4 w-4" />
              {t('scheduleSend.saveDraft')}
            </Button>
          )}

          <Dialog open={showConfirm} onOpenChange={setShowConfirm}>
          <DialogTrigger
            render={
              <Button
                disabled={!name.trim() || isProcessing}
                className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              />
            }
          >
            <Send className="h-4 w-4" />
            {t('scheduleSend.sendNow')}
          </DialogTrigger>
          <DialogContent className="border-border bg-popover sm:max-w-md">
            <DialogHeader>
              <DialogTitle className="text-popover-foreground">{t('scheduleSend.confirmTitle')}</DialogTitle>
              <DialogDescription className="text-muted-foreground">
                {t.rich('scheduleSend.confirmDesc', {
                  count: estimatedReach,
                  template: template.name,
                  b: (chunks) => (
                    <span className="font-medium text-popover-foreground">{chunks}</span>
                  ),
                })}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                variant="outline"
                onClick={() => setShowConfirm(false)}
                className="border-border text-muted-foreground"
              >
                {t('cancel')}
              </Button>
              <Button
                onClick={() => {
                  setShowConfirm(false);
                  onSend();
                }}
                className="bg-primary text-primary-foreground hover:bg-primary/90"
              >
                <Send className="h-4 w-4" />
                {t('scheduleSend.sendNow')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        </div>
      </div>
    </div>
  );
}
