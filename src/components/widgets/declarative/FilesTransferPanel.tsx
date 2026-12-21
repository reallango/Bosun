'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { AlertTriangle, ArrowRight, Check, Copy, Loader2, Trash2, X } from 'lucide-react';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { readJson } from '@/lib/api/readJson';
import {
  apiErrorMessage, deleteSourceBody, deleteSourceOutcome, deleteSourceRetry, isActiveTransfer, transferProgressView,
  transferResultCard, transferSpeed,
  type DeleteSourcePlan, type DeleteSourceResult, type DeleteTrouble, type TransferResultCard, type TransferView,
} from '@/lib/widgets/runtime/transfer-view';
import type { DeleteSourceAccount } from '@/lib/transfer/types';
import { FilesPortal } from './FilesPortal';
import { buttonClass, iconButtonClass } from './styles';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const FINISHED_WINDOW_MS = 60 * 60 * 1000;

function visibleJobs(list: TransferView[], dismissed: ReadonlySet<string>): TransferView[] {
  return list
    .filter(job => !dismissed.has(job.id))
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 8);
}

export interface UseTransferJobsOptions {
  /** The server whose File Manager shows the panel: jobs from or to it are listed. */
  serverId: string;
  enabled: boolean;
  /** How often a running job is polled. */
  pollMs?: number;
  /** A job this session watched finish (or a job that was already running when the page loaded). */
  onFinished?: (job: TransferView) => void;
}

export interface TransferJobsState {
  jobs: TransferView[];
  speeds: Record<string, string>;
  error: string | null;
  /** Poll the list once and start watching these new jobs. */
  watch: (ids: readonly string[]) => void;
  cancel: (id: string) => Promise<void>;
  deleteSource: (id: string, plan: DeleteSourcePlan, opts?: { account?: DeleteSourceAccount }) => Promise<DeleteSourceResult>;
  dismiss: (id: string) => void;
  clearError: () => void;
}

/**
 * The browser side of a transfer job: it polls the small status document, not the file bytes. A reload starts again from
 * `GET /api/transfers`, so a job that kept running while the page was away comes back with its progress.
 */
export function useTransferJobs(opts: UseTransferJobsOptions): TransferJobsState {
  const { serverId, enabled, pollMs = 2_000 } = opts;
  const [jobs, setJobs] = useState<TransferView[]>([]);
  const [speeds, setSpeeds] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const dismissed = useRef(new Set<string>());
  const watched = useRef(new Set<string>());
  const finishedHandled = useRef(new Set<string>());
  const samples = useRef(new Map<string, { bytes: number; at: number }>());
  const onFinishedRef = useRef(opts.onFinished);
  onFinishedRef.current = opts.onFinished;

  const load = useCallback(async () => {
    try {
      const res = await fetchWithAuth('/api/transfers?limit=50');
      const json = await readJson<{ data?: { transfers?: TransferView[] }; error?: unknown }>(res);
      if (!res.ok) { setError(apiErrorMessage(res.status, json)); return; }
      const raw = (json.data?.transfers ?? []).filter(job => job && (job.from?.serverId === serverId || job.to?.serverId === serverId));
      const cutoff = Date.now() - FINISHED_WINDOW_MS;
      // A finished job is shown when this page watched it, or when it finished recently; old results stay out of the way.
      const list = raw.filter(job => isActiveTransfer(job.status) || watched.current.has(job.id) || (job.finishedAt ?? job.updatedAt) >= cutoff);
      const now = Date.now();
      const measured: Record<string, string> = {};
      for (const job of list) {
        const active = isActiveTransfer(job.status);
        if (active) watched.current.add(job.id);
        const sample = samples.current.get(job.id);
        if (active && sample) {
          const speed = transferSpeed(job.progress.bytesDone - sample.bytes, now - sample.at);
          if (speed) measured[job.id] = speed;
        }
        samples.current.set(job.id, { bytes: job.progress.bytesDone, at: now });
      }
      setSpeeds(previous => ({ ...previous, ...measured }));
      setJobs(visibleJobs(list, dismissed.current));
      setError(null);
      for (const job of list) {
        if (isActiveTransfer(job.status) || !watched.current.has(job.id) || finishedHandled.current.has(job.id)) continue;
        finishedHandled.current.add(job.id);
        onFinishedRef.current?.(job);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [serverId]);

  useEffect(() => {
    if (!enabled) { setJobs([]); setSpeeds({}); setError(null); return; }
    void load();
  }, [enabled, load]);

  const active = jobs.some(job => isActiveTransfer(job.status));
  useEffect(() => {
    if (!enabled || !active) return;
    const timer = setInterval(() => { void load(); }, pollMs);
    return () => clearInterval(timer);
  }, [enabled, active, load, pollMs]);

  const watch = useCallback((ids: readonly string[]) => {
    for (const id of ids) watched.current.add(id);
    void load();
  }, [load]);

  const cancel = useCallback(async (id: string) => {
    const res = await fetchWithAuth(`/api/transfers/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
    const json = await readJson<{ error?: unknown }>(res);
    if (!res.ok) throw new Error(apiErrorMessage(res.status, json));
    await load();
  }, [load]);

  const deleteSource = useCallback(async (id: string, plan: DeleteSourcePlan, opts?: { account?: DeleteSourceAccount }) => {
    const res = await fetchWithAuth(`/api/transfers/${encodeURIComponent(id)}/delete-source`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(deleteSourceBody(plan, opts?.account)),
    });
    const json = await readJson<{ data?: DeleteSourceResult; error?: unknown }>(res);
    if (!res.ok || !json.data) throw new Error(apiErrorMessage(res.status, json));
    await load();
    return json.data;
  }, [load]);

  const dismiss = useCallback((id: string) => {
    dismissed.current.add(id);
    setJobs(previous => previous.filter(job => job.id !== id));
  }, []);

  const clearError = useCallback(() => setError(null), []);

  return { jobs, speeds, error, watch, cancel, deleteSource, dismiss, clearError };
}

function IssueList({ label, items }: { label: string; items: Array<{ rel: string; reason: string }> }) {
  if (!items.length) return null;
  const shown = items.slice(0, 5);
  return (
    <div>
      <p className="font-medium">{label} ({items.length})</p>
      <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
        {shown.map((item, index) => (
          <li key={`${item.rel}-${index}`} className="break-words">{item.rel === '' ? 'the source itself' : item.rel}: {item.reason}</li>
        ))}
        {items.length > shown.length && <li>and {items.length - shown.length} more</li>}
      </ul>
    </div>
  );
}

function DeleteSourceDialog({ job, plan, onClose, onConfirm }: {
  job: TransferView;
  plan: DeleteSourcePlan;
  onClose: () => void;
  onConfirm: (plan: DeleteSourcePlan) => Promise<DeleteSourceResult>;
}) {
  const titleId = useId();
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<string | null>(null);
  const needsAcknowledge = plan.acknowledge === 'unverified';
  const shown = plan.items.slice(0, 10);

  const confirm = async () => {
    if (busy || (needsAcknowledge && !acknowledged)) return;
    setBusy(true);
    setError(null);
    try {
      setOutcome(deleteSourceOutcome(await onConfirm(plan)));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <FilesPortal>
      <div role="dialog" aria-modal="true" aria-labelledby={titleId} className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onClick={() => { if (!busy) onClose(); }}>
        <div className="w-full max-w-lg rounded-lg border border-border bg-card p-4 text-xs shadow-xl" onClick={event => event.stopPropagation()}>
          <div className="flex items-center gap-2">
            <h3 id={titleId} className="min-w-0 flex-1 truncate text-sm font-semibold">{plan.title}</h3>
            <button type="button" className={iconButtonClass} aria-label="Close" onClick={onClose} disabled={busy}><X className="size-4" aria-hidden /></button>
          </div>
          <p className="mt-2 text-muted-foreground">{plan.intro}</p>
          {plan.items.length > 0 && (
            <ul className="mt-2 max-h-40 list-disc space-y-0.5 overflow-auto rounded border border-border p-2 pl-6">
              {shown.map(rel => <li key={rel} className="break-all">{rel === '' ? 'the source itself' : rel}</li>)}
              {plan.more > 0 && <li>and {plan.more} more</li>}
              {plan.more === 0 && plan.items.length > shown.length && <li>and {plan.items.length - shown.length} more</li>}
            </ul>
          )}
          <p className={`mt-2 rounded border px-2 py-1 ${needsAcknowledge ? 'border-destructive/40 bg-destructive/10 text-destructive' : 'border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200'}`}>
            <AlertTriangle className="mr-1 inline size-3" aria-hidden />{plan.warning}
          </p>
          {needsAcknowledge && (
            <label className="mt-2 flex items-start gap-2">
              <input type="checkbox" className="mt-0.5" checked={acknowledged} onChange={event => setAcknowledged(event.target.checked)} />
              <span>I understand that files which were not verified will be deleted and cannot be recovered.</span>
            </label>
          )}
          {error && <p role="alert" className="mt-2 break-words rounded border border-destructive/30 bg-destructive/10 px-2 py-1 text-destructive">{error}</p>}
          {outcome && <p role="status" className="mt-2 break-words rounded border border-success/30 bg-success/10 px-2 py-1 text-success">{outcome}</p>}
          <p className="mt-2 text-[11px] text-muted-foreground">Transfer {job.id.slice(0, 8)}. Every file is read once more before it is deleted.</p>
          <div className="mt-3 flex justify-end gap-2">
            <button type="button" className={buttonClass} onClick={onClose} disabled={busy}>{outcome ? 'Close' : 'Cancel'}</button>
            {!outcome && (
              <button type="button" className={buttonClass} onClick={() => void confirm()} disabled={busy || (needsAcknowledge && !acknowledged)}>
                {busy ? 'Deleting…' : plan.confirmLabel}
              </button>
            )}
          </div>
        </div>
      </div>
    </FilesPortal>
  );
}

function DeleteTroubleBlock({ trouble }: { trouble: DeleteTrouble }) {
  return (
    <div className="rounded border border-amber-300 bg-amber-50 px-2 py-1 text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
      <p className="break-words">{trouble.message}</p>
      <details className="mt-1">
        <summary className="cursor-pointer text-[11px] underline">Technical details</summary>
        <IssueList label="Not deleted" items={trouble.technical} />
      </details>
    </div>
  );
}

function AdminRetryPrompt({ title, intro, confirmLabel, busy, error, onCancel, onConfirm }: {
  title: string;
  intro: string;
  confirmLabel: string;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div className="rounded border border-border bg-muted/40 px-2 py-1">
      <p className="font-medium">{title}</p>
      <p className="mt-0.5 break-words text-muted-foreground">{intro}</p>
      {error && <p role="alert" className="mt-1 break-words rounded border border-destructive/30 bg-destructive/10 px-2 py-1 text-destructive">{error}</p>}
      <div className="mt-1 flex justify-end gap-2">
        <button type="button" className={buttonClass} onClick={onCancel} disabled={busy}>Cancel</button>
        <button type="button" className={buttonClass} onClick={onConfirm} disabled={busy}>{busy ? 'Retrying…' : confirmLabel}</button>
      </div>
    </div>
  );
}

function JobCard({ job, speed, nameOf, canDeleteSource, canUseServiceAccount, onCancel, onDeleteSource, onDismiss }: {
  job: TransferView;
  speed?: string;
  nameOf: (serverId: string) => string;
  canDeleteSource: (serverId: string) => boolean;
  canUseServiceAccount: (serverId: string) => boolean;
  onCancel: (id: string) => Promise<void>;
  onDeleteSource: (id: string, plan: DeleteSourcePlan, opts?: { account?: DeleteSourceAccount }) => Promise<DeleteSourceResult>;
  onDismiss: (id: string) => void;
}) {
  const progress = transferProgressView(job);
  const card: TransferResultCard | null = transferResultCard(job, nameOf);
  const [cancelling, setCancelling] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<DeleteSourcePlan | null>(null);
  const [retryHidden, setRetryHidden] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const retry = card?.deleteTrouble && !retryHidden ? deleteSourceRetry(job, canUseServiceAccount(job.from.serverId)) : null;
  const Icon = job.mode === 'move' ? ArrowRight : Copy;

  const cancel = async () => {
    if (cancelling) return;
    setCancelling(true);
    setActionError(null);
    try { await onCancel(job.id); }
    catch (err) { setActionError(err instanceof Error ? err.message : String(err)); }
    finally { setCancelling(false); }
  };

  const retryAsAdmin = async () => {
    if (!retry || retrying) return;
    setRetrying(true);
    setRetryError(null);
    try {
      await onDeleteSource(job.id, retry.plan, { account: 'service' });
    } catch (err) {
      setRetryError(err instanceof Error ? err.message : String(err));
    } finally {
      setRetrying(false);
    }
  };

  const toneClass = card?.tone === 'error'
    ? 'border-destructive/40 bg-destructive/5'
    : card?.tone === 'warning'
      ? 'border-amber-300 bg-amber-50/60 dark:border-amber-800 dark:bg-amber-950/20'
      : 'border-success/30 bg-success/5';

  return (
    <div className={`rounded border p-2 text-xs ${card ? toneClass : 'border-border'}`}>
      <div className="flex items-center gap-2">
        <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 truncate font-medium" title={`${nameOf(job.from.serverId)}:${job.from.path} → ${nameOf(job.to.serverId)}:${job.to.dir}`}>
          {job.mode === 'move' ? 'Move' : 'Copy'} {nameOf(job.from.serverId)}:{job.from.path} → {nameOf(job.to.serverId)}:{job.to.dir}
        </span>
        <span className="shrink-0 text-muted-foreground">{card ? null : progress.phase}</span>
        {!progress.active && <button type="button" className={iconButtonClass} aria-label="Dismiss this transfer" onClick={() => onDismiss(job.id)}><X className="size-3" aria-hidden /></button>}
      </div>

      {progress.active && (
        <>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-muted-foreground">
            {progress.active && <Loader2 className="size-3 animate-spin motion-reduce:animate-none" aria-hidden />}
            <span>{progress.phase}</span>
            <span>{progress.files}</span>
            <span>{progress.bytes}</span>
            {speed && <span>{speed}</span>}
            {progress.current && <span className="min-w-0 flex-1 truncate" title={progress.current}>· {progress.current}</span>}
            <button type="button" className={`${buttonClass} ml-auto`} onClick={() => void cancel()} disabled={cancelling || job.cancelRequested}>
              {cancelling || job.cancelRequested ? 'Cancelling…' : 'Cancel'}
            </button>
          </div>
          <div
            role="progressbar" aria-label="Transfer progress" aria-valuemin={0} aria-valuemax={100}
            aria-valuenow={progress.percent ?? undefined}
            className="mt-1 h-1 overflow-hidden rounded bg-muted"
          >
            <span className="block h-full bg-primary transition-[width]" style={{ width: `${progress.percent ?? 0}%` }} />
          </div>
        </>
      )}

      {card && (
        <div className="mt-1 space-y-1.5">
          <div className="flex items-center gap-1 font-medium">
            {card.tone === 'error' ? <AlertTriangle className="size-3 text-destructive" aria-hidden /> : <Check className={`size-3 ${card.tone === 'warning' ? 'text-amber-600 dark:text-amber-300' : 'text-success'}`} aria-hidden />}
            {card.title}
          </div>
          {card.summary.map(line => <p key={line} className="break-words">{line}</p>)}
          {card.keptStatement && <p className="font-medium">{card.keptStatement}</p>}
          {card.deleted.length > 0 && (
            <div>
              <p className="font-medium">Deleted from the source ({card.deleted.length})</p>
              <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
                {card.deleted.slice(0, 5).map(rel => <li key={rel} className="break-all">{rel === '' ? 'the source itself' : rel}</li>)}
                {card.deleted.length > 5 && <li>and {card.deleted.length - 5} more</li>}
              </ul>
            </div>
          )}
          <IssueList label="Skipped" items={card.skipped} />
          <IssueList label="Failed" items={card.failed} />
          {card.deleteTrouble
            ? <DeleteTroubleBlock trouble={card.deleteTrouble} />
            : <IssueList label="Not deleted" items={[...card.deleteSkipped, ...card.deleteFailed]} />}
          {card.leftovers.length > 0 && (
            <div>
              <p className="font-medium">Left at the destination</p>
              <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
                {card.leftovers.map(line => <li key={line} className="break-words">{line}</li>)}
              </ul>
            </div>
          )}
          {card.warnings.length > 0 && (
            <div>
              <p className="font-medium">Warnings</p>
              <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
                {card.warnings.map((warning, index) => <li key={`${warning}-${index}`} className="break-words">{warning}</li>)}
              </ul>
            </div>
          )}
          {job.message && <p className="break-words text-muted-foreground">{job.message}</p>}
          {retry && (
            <AdminRetryPrompt
              title={retry.title} intro={retry.intro} confirmLabel={retry.confirmLabel}
              busy={retrying} error={retryError}
              onCancel={() => setRetryHidden(true)} onConfirm={() => void retryAsAdmin()}
            />
          )}
          {card.deleteSource && canDeleteSource(job.from.serverId) && (
            <button type="button" className={`${buttonClass} text-destructive`} onClick={() => setConfirmDelete(card.deleteSource)}>
              <Trash2 className="size-3" aria-hidden /> Delete the source myself…
            </button>
          )}
        </div>
      )}

      {actionError && <p role="alert" className="mt-1 break-words rounded border border-destructive/30 bg-destructive/10 px-2 py-1 text-destructive">{actionError}</p>}
      {confirmDelete && (
        <DeleteSourceDialog
          job={job} plan={confirmDelete} onClose={() => setConfirmDelete(null)}
          onConfirm={plan => onDeleteSource(job.id, plan)}
        />
      )}
    </div>
  );
}

export interface FilesTransferPanelProps {
  jobs: TransferView[];
  speeds?: Record<string, string>;
  error?: string | null;
  nameOf: (serverId: string) => string;
  /** Whether the caller may delete on a server; the API checks it again. */
  canDeleteSource?: (serverId: string) => boolean;
  /**
   * Whether the caller may use the admin service account on a server (the File Manager admin permission). It only
   * decides whether the "Retry as admin" prompt is shown; the API checks the permission again on the source server.
   */
  canUseServiceAccount?: (serverId: string) => boolean;
  onCancel: (id: string) => Promise<void>;
  onDeleteSource: (id: string, plan: DeleteSourcePlan, opts?: { account?: DeleteSourceAccount }) => Promise<DeleteSourceResult>;
  onDismiss: (id: string) => void;
  onClearError?: () => void;
}

/** Running and recent transfers of this server, each with its progress or its result card. */
export function FilesTransferPanel({ jobs, speeds = {}, error, nameOf, canDeleteSource = () => true, canUseServiceAccount = () => false, onCancel, onDeleteSource, onDismiss, onClearError }: FilesTransferPanelProps) {
  if (!jobs.length && !error) return null;
  return (
    <section aria-label="Cross-server transfers" className="shrink-0 space-y-1">
      {error && (
        <div role="alert" className="flex items-start gap-2 rounded border border-destructive/30 bg-destructive/10 px-2 py-1 text-xs text-destructive">
          <span className="min-w-0 flex-1 break-words">{error}</span>
          {onClearError && <button type="button" className={iconButtonClass} aria-label="Dismiss the transfer error" onClick={onClearError}><X className="size-3" aria-hidden /></button>}
        </div>
      )}
      {jobs.map(job => (
        <JobCard
          key={job.id} job={job} speed={speeds[job.id]} nameOf={nameOf} canDeleteSource={canDeleteSource}
          canUseServiceAccount={canUseServiceAccount}
          onCancel={onCancel} onDeleteSource={onDeleteSource} onDismiss={onDismiss}
        />
      ))}
    </section>
  );
}
