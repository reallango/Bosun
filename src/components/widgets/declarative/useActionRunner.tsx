'use client';

import { waitForJobEnd, type JobState } from './job-wait';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Dialog } from 'radix-ui';
import dynamic from 'next/dynamic';
import { X } from 'lucide-react';
import { useAuth } from '@/hooks/useAuth';
import { useWidgetJob } from '@/hooks/useWidgetJob';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { readJson } from '@/lib/api/readJson';
import { WidgetLoading } from '@/components/widgets/WidgetLoading';
import { ConfirmActionDialog, apiAction } from '@/components/widgets/shared/ConfirmActionDialog';
import { HostBusyDialog } from '@/components/servers/HostBusyDialog';
import { isBusyRefusal, mayOverrideBusy, type ApiActionError } from '@/lib/api/power';
import { fillTemplate, getPath, type ParamSpec } from '@/lib/widgets/runtime/spec';
import { shellSessionId } from '@/lib/widgets/runtime/shell-session';
import { displayBasePath } from '@/lib/display/endpoint';
import { confirmTemplateContext, type PublicActionLike } from '@/lib/widgets/runtime/layout';
import { hasRole } from '@/lib/auth/levels';
import { IconBtn, type Row } from './parts';
import { saveStream, streamUrl } from './stream-xhr';
import { filesServiceAvailable, serviceAccountHint, type ServiceBlockLike } from '@/lib/widgets/runtime/service-hint';

// The terminal (xterm) loads only when a container shell is opened.
const SSHTerminalWidget = dynamic(
  () => import('@/components/widgets/ssh-terminal').then(m => m.SSHTerminalWidget),
  { ssr: false, loading: () => <WidgetLoading /> },
);

export type PublicAction = PublicActionLike;

/** The values an action is called with: a parameter's `from` field of the row, else its default. */
export function paramsFor(action: PublicAction, row: Row | null): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, p] of Object.entries(action.params) as [string, ParamSpec][]) {
    const fromRow = p.from && row ? getPath(row, p.from) : undefined;
    out[name] = fromRow !== undefined && fromRow !== null ? (p.type === 'number' ? Number(fromRow) : p.type === 'boolean' ? Boolean(fromRow) : String(fromRow)) : p.default;
  }
  return out;
}

/** How long a form or confirmation dialog waits for the background job it started before it closes and leaves the job to Activity. */
export const QUICK_JOB_WAIT_MS = 20_000;
export type SubmitResult = { ok: boolean; error?: string };
/** Where an editor submit came from (so the job can be reopened), and the task whose saved secrets it uses. */
export type SubmitExtra = { origin?: unknown; savedFrom?: string; /** The screen row, for confirmation placeholders when there is no row action. */ confirmContext?: unknown };
interface Pending { action: PublicAction; row: Row | null; params?: Record<string, unknown>; extra?: SubmitExtra; resolve?: (r: SubmitResult) => void }

/** A disruptive action the server's busy guard refused: nothing ran, and some people may override it. */
interface BusyRefusal {
  action: PublicAction;
  row: Row | null;
  params?: Record<string, unknown>;
  extra?: SubmitExtra;
  reason: string;
  unknown: boolean;
  /** The form that asked and is waiting for an answer, when a confirmation dialog started the action. */
  resolve?: (r: SubmitResult) => void;
}

interface Options {
  actions: PublicAction[];
  version: number;
  serverId: string;
  widgetType: string;
  widgetId: string;
  /** What `{field}` in a confirmation reads when the action was not started from a row. */
  templateContext: unknown;
  /** The title of a row, for the output window of an action with a text result. */
  rowTitle?: (row: Row) => string;
  /** Called after an action changed something on the host (refresh the data shown). */
  changed: () => void;
  /** A `screen` action was clicked: open that screen with the row as its context. */
  openScreen?: (screenId: string, row: Row | null) => void;
  /** The widget's saved `account` setting and layout blocks: a files action refused for rights may name the service account. */
  serviceAccount?: unknown;
  serviceBlocks?: unknown;
}

/**
 * Starts the actions of a package widget for the widget and for its screens: confirmation, the API call (the same one API
 * keys use), toasts, text output, terminals and jobs. `dialogs` holds the pop-ups it needs; render it once.
 */
export function useActionRunner(o: Options) {
  const { user, can } = useAuth();
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  /** A disruptive action the busy guard refused; the dialog shows the reason and, for Full access, the override step. */
  const [refused, setRefused] = useState<BusyRefusal | null>(null);
  const [output, setOutput] = useState<{ title: string; text: string } | null>(null);
  const [shellFor, setShellFor] = useState<{ token: string; label: string; sessionId: string } | null>(null);
  const { job, refresh: refreshJob, cancel } = useWidgetJob(o.serverId, o.widgetType, o.actions.some(a => a.job));
  const settled = useRef(false);
  const lastConfirmError = useRef<string | undefined>(undefined);
  // The busy refusal the dialog is showing, and whether the form that asked has had its answer yet.
  const busyRef = useRef<BusyRefusal | null>(null);
  const busyDone = useRef(true);
  // A double click or two handlers must not POST the same action twice.
  const inFlight = useRef(new Set<string>());

  // A rights refusal on the shell account can point at the service account only when the widget has a service variant
  // this caller may run. Policy refusals never get the hint (see service-hint.ts).
  const serviceAvailable = filesServiceAvailable(o.serviceBlocks as ServiceBlockLike[] | undefined, o.actions, can, o.serverId);
  const hintFor = useCallback(
    (message: string) => serviceAccountHint(o.serviceAccount, serviceAvailable, message),
    [o.serviceAccount, serviceAvailable],
  );
  const withHint = useCallback((message: string) => {
    const hint = hintFor(message);
    return hint ? `${message} ${hint}` : message;
  }, [hintFor]);

  // A job (a pull, a stack deploy) changed things on the host when it ends: have the screens and the widget load again.
  const changedRef = useRef(o.changed);
  changedRef.current = o.changed;
  const lastStatus = useRef<string | undefined>(undefined);
  useEffect(() => {
    const s = job?.status;
    if (lastStatus.current === 'running' && s && s !== 'running') {
      changedRef.current();
      if (s === 'error' || s === 'lost') {
        const label = o.actions.find(a => a.id === job?.actionId)?.label ?? job?.actionId ?? 'Task';
        setNotice(withHint(`${label} failed: ${job?.message || (s === 'lost' ? 'the job was lost' : 'the job failed')}`));
      }
    }
    lastStatus.current = s;
  }, [job?.status, job?.actionId, job?.message, withHint]);

  // A web terminal asks for the person's own login and is only available to Full access; the action's permission still applies.
  const allowed = useCallback((a: PublicAction) => can(a.permission, o.serverId) && (a.kind !== 'terminal' || hasRole(user?.role, 'admin')), [can, o.serverId, user?.role]);
  // Bosun's own power action always asks first, even if the package left `confirm` out.
  const needsConfirm = useCallback((a: PublicAction) => !!a.confirm || a.kind === 'power', []);

  /** Show the busy refusal; the person either gives up or overrides it, and the form that asked hears the answer once. */
  const showBusy = useCallback((refusal: BusyRefusal) => {
    busyRef.current = refusal;
    busyDone.current = false;
    setRefused(refusal);
  }, []);

  const settleBusy = useCallback((result: SubmitResult) => {
    if (busyDone.current) return;
    busyDone.current = true;
    busyRef.current?.resolve?.(result);
    busyRef.current = null;
    setRefused(null);
  }, []);

  /** Runs the action; throws when it fails (a confirmation dialog shows the message). Resolves with the job id for a background job. */
  const run = useCallback(async (action: PublicAction, row: Row | null, override?: Record<string, unknown>, extra?: SubmitExtra, busyOverride?: { override_busy: true; override_text: string }): Promise<{ jobId?: string; busy?: string }> => {
    const body = override ?? paramsFor(action, row);
    const key = `${action.id}|${JSON.stringify(body)}`;
    if (inFlight.current.has(key)) return {};
    inFlight.current.add(key);
    setBusy(action.id);
    // A display action opens its console in a new tab. Open the tab now, while the click's user gesture still counts (a
    // tab opened after the request would be blocked), then point it at the console page once the session exists.
    let displayTab: Window | null = null;
    let displayTabUsed = false;
    try {
      // A download action is a stream (level 30/36): the button saves the file through the widget-streams route, with the
      // row's own parameters, the widget instance and — when the action asks first — `confirm=1` after the person said
      // yes. It never reaches the action route, which has no implementation for a stream.
      if (action.kind === 'download') {
        // `confirm=1` is only sent when the action declares a confirmation: `run` is reached for it after the person
        // confirmed (the dialog is the only way in), so the server's own confirmation rule is satisfied, never skipped.
        const query = action.confirm ? { ...body, confirm: '1' } : body;
        const name = await saveStream(streamUrl(o.serverId, o.widgetType, action.id, query, o.widgetId), action.label, fetchWithAuth);
        setNotice(`${action.label}: saved ${name}`);
        if (action.after === 'refresh') o.changed();
        return {};
      }
      if (action.kind === 'display') {
        displayTab = window.open('about:blank', '_blank');
        if (displayTab) displayTab.opener = null;
      }
      const d = await apiAction(fetchWithAuth, `/api/servers/${o.serverId}/widget-actions/${encodeURIComponent(o.widgetType)}/${encodeURIComponent(action.id)}`, 'POST', {
        params: body, ...(needsConfirm(action) ? { confirm: true } : {}), ...(o.version >= 2 ? { widgetId: o.widgetId } : {}),
        ...(extra?.origin ? { origin: extra.origin } : {}), ...(extra?.savedFrom ? { savedFrom: extra.savedFrom } : {}),
        ...(busyOverride ?? {}),
      }) as { success?: boolean; output?: string; error?: string; exitCode?: number; timedOut?: boolean; message?: string; jobId?: string; display?: { url?: string; warning?: string } };
      // The URL is relative and on this origin, so it keeps a reverse proxy's base path.
      if (d.display?.url) {
        const url = `${displayBasePath(window.location)}${d.display.url}`;
        if (displayTab && !displayTab.closed) { displayTab.location.href = url; displayTabUsed = true; }
        else window.open(url, '_blank', 'noopener,noreferrer');
        setNotice(`${action.label}: opened in a new tab${d.display.warning ? ` — ${d.display.warning}` : ''}`);
        return {};
      }
      if (d.jobId) { setNotice(`${action.label} started. Follow it with the bell at the top (Tasks): its steps, its log, and the way back to this screen.`); await refreshJob(); return { jobId: d.jobId }; }   // started in the background
      const text = [d.output, d.error].filter(s => s && s.trim()).join('\n').trim();
      if (!d.success) throw new Error((d.message || text).slice(0, 300) || (d.timedOut ? 'The command timed out' : `The command failed (exit ${d.exitCode})`));
      if (action.kind === 'power') {
        const name = (o.templateContext as { server?: { name?: string } } | null)?.server?.name || 'the server';
        setNotice(`${action.power === 'shutdown' ? 'Shutdown' : 'Restart'} sent to ${name}`);
      } else if (action.result === 'text') setOutput({ title: `${action.label}${row && o.rowTitle ? `: ${o.rowTitle(row)}` : ''}`, text: text || '(no output)' });
      else if (action.result === 'toast') setNotice(d.message || `${action.label}: ${text ? text.split('\n')[0].slice(0, 120) : 'done'}`);
      // A power action takes the host down: look again once it is back (the poller also re-checks its data after the
      // settle delay, so the second look sees the post-reboot answer).
      if (action.kind === 'power') { setTimeout(o.changed, 10_000); setTimeout(o.changed, 30_000); }
      else if (action.after === 'refresh') setTimeout(o.changed, 2500);
      return {};
    } catch (err) {
      // The host is busy (or a guard could not tell): nothing ran, so this is a question, not a failure to report.
      if (isBusyRefusal(err)) {
        const reason = err instanceof Error ? err.message : String(err);
        showBusy({ action, row, params: override, extra, reason, unknown: (err as ApiActionError).code === 'HOST_BUSY_UNKNOWN' });
        return { busy: reason };
      }
      throw err;
    } finally {
      if (!displayTabUsed && displayTab && !displayTab.closed) displayTab.close();
      inFlight.current.delete(key);
      setBusy(null);
    }
  }, [o.serverId, o.widgetType, o.widgetId, o.version, o.rowTitle, o.changed, o.templateContext, refreshJob, needsConfirm, showBusy]);

  /**
   * Wait until a background job ends; throws when it failed, was cancelled or disappeared. With `giveUpMs` it stops
   * waiting after that long and resolves while the job is still running (the job carries on; Activity has it).
   */
  const waitForJob = useCallback(async (jobId: string, giveUpMs?: number): Promise<void> => {
    return waitForJobEnd(jobId, giveUpMs, {
      fetchJob: async id => {
        const res = await fetchWithAuth(`/api/servers/${o.serverId}/widget-jobs/${encodeURIComponent(o.widgetType)}?id=${encodeURIComponent(id)}`);
        const json = await readJson<{ data?: { job?: JobState | null } }>(res);
        return json.data?.job;
      },
    });
  }, [o.serverId, o.widgetType]);

  /** Start an action from a row, a button or a form. Asks for confirmation first when the action does. */
  const start = useCallback((action: PublicAction, row: Row | null, params?: Record<string, unknown>) => {
    if (action.kind === 'screen') { if (action.screen) o.openScreen?.(action.screen, row); return; }
    if (action.kind === 'terminal') {
      const ref = action.terminal ? String(getPath(row, action.terminal.ref) ?? '') : '';
      if (!ref) { setNotice(`${action.label}: this row has nothing to open it in`); return; }
      // The server checks the target and signs the command the package declared; the terminal then asks for the person's own login.
      const sessionId = shellSessionId(action.terminal?.session || action.id, o.serverId, ref);
      apiAction(fetchWithAuth, `/api/servers/${o.serverId}/widget-actions/${encodeURIComponent(o.widgetType)}/${encodeURIComponent(action.id)}`, 'POST', { ref })
        .then(d => { const x = d as { token?: string; label?: string }; if (x.token) setShellFor({ token: x.token, label: x.label || ref, sessionId }); else setNotice(`${action.label}: no terminal token was returned`); })
        .catch(err => setNotice(`${action.label}: ${err instanceof Error ? err.message : String(err)}`));
      return;
    }
    if (needsConfirm(action)) setPending({ action, row, params });
    else run(action, row, params).catch(err => setNotice(withHint(`${action.label} failed: ${err instanceof Error ? err.message : String(err)}`)));
  }, [o, run, needsConfirm, withHint]);

  /** Like `start` for a form that wants to know how it went: resolves true when the action ran and succeeded. */
  const submit = useCallback((action: PublicAction, params: Record<string, unknown>, extra?: SubmitExtra): Promise<SubmitResult> => {
    if (needsConfirm(action)) {
      settled.current = false;
      lastConfirmError.current = undefined;
      return new Promise<SubmitResult>(resolve => setPending({ action, row: null, params, extra, resolve }));
    }
    // The message goes back to the form that asked (it shows it where the person is looking), not to the page behind a pop-up.
    // A quick background job (a snapshot) is waited for, so its failure shows in the form that started it; a long one lets the form close.
    return run(action, null, params, extra)
      .then(async r => {
        if (r.busy) return { ok: false, error: withHint(r.busy) };
        if (r.jobId) await waitForJob(r.jobId, QUICK_JOB_WAIT_MS);
        return { ok: true };
      })
      .then(r => r, err => ({ ok: false, error: withHint(err instanceof Error ? err.message : String(err)) }));
  }, [run, needsConfirm, waitForJob, withHint]);

  const confirmCtx = confirmTemplateContext(pending?.row, pending?.extra?.confirmContext, o.templateContext);
  const powerConfirm = pending?.action.kind === 'power' ? pending.action.power : undefined;
  const powerServer = (o.templateContext as { server?: { name?: string } } | null)?.server?.name || 'the server';
  const fallbackTitle = powerConfirm ? `${powerConfirm === 'shutdown' ? 'Shut down' : 'Restart'} ${powerServer}?` : '';
  const fallbackText = powerConfirm
    ? `${powerServer} will ${powerConfirm === 'shutdown' ? 'shut down' : 'restart'}. Running services and sessions on it are interrupted and it is unreachable until it is back up. This action will be logged.`
    : (pending?.action.label ?? '');

  const dialogs = (
    <>
      <ConfirmActionDialog
        open={!!pending}
        onOpenChange={open => { if (!open) { if (pending?.resolve && !settled.current) pending.resolve({ ok: false, error: lastConfirmError.current }); setPending(null); } }}
        title={pending?.action.confirm ? fillTemplate(pending.action.confirm.title, confirmCtx) : fallbackTitle}
        description={pending?.action.confirm?.text ? fillTemplate(pending.action.confirm.text, confirmCtx) : fallbackText}
        confirmLabel={pending?.action.label ?? ''}
        destructive={!!pending?.action.confirm?.destructive || !!powerConfirm}
        hintFor={hintFor}
        requireText={pending?.action.confirm?.requireText ? fillTemplate(pending.action.confirm.requireText, confirmCtx) : undefined}
        onConfirm={async () => {
          if (!pending) return;
          try {
            const started = await run(pending.action, pending.row, pending.params, pending.extra);   // a failure is shown in the dialog
            if (started.busy) {
              // The busy dialog takes over, so the two are never open together; the form hears the answer once, when the
              // person closes it or the override runs.
              if (busyRef.current) busyRef.current.resolve = pending.resolve;
              setPending(null);
              return;
            }
            if (started.jobId) await waitForJob(started.jobId, QUICK_JOB_WAIT_MS);                    // so is the failure of a quick job
          } catch (err) {
            lastConfirmError.current = err instanceof Error ? err.message : String(err);
            throw err;
          }
          settled.current = true;
          pending.resolve?.({ ok: true });
        }}
      />

      <HostBusyDialog
        open={!!refused}
        onOpenChange={open => { if (!open) settleBusy({ ok: false, error: refused?.reason }); }}
        serverName={powerServer}
        reason={refused?.reason ?? null}
        unknown={refused?.unknown}
        // The server checks both again: Full access, and the permission this action itself needs.
        canOverride={!!refused && mayOverrideBusy(user?.role, can(refused.action.permission, o.serverId))}
        what={`running ${refused?.action.label ?? 'this action'}`}
        onOverride={async typed => {
          if (!refused) return;
          // A refused override (the wrong name, an API key) throws, and the override step shows why and stays open.
          await run(refused.action, refused.row, refused.params, refused.extra, { override_busy: true, override_text: typed });
          settleBusy({ ok: true });
        }}
      />

      <Dialog.Root open={!!shellFor} onOpenChange={open => { if (!open) setShellFor(null); }}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-[60] bg-black/50" />
          <Dialog.Content className="fixed inset-0 z-[60] flex flex-col bg-background p-2 text-foreground shadow-xl sm:inset-6 sm:rounded-xl sm:border sm:border-border lg:inset-x-[8%]">
            <div className="mb-2 flex items-center justify-between gap-2 px-1">
              <Dialog.Title className="truncate font-semibold">{shellFor?.label}</Dialog.Title>
              <Dialog.Description className="sr-only">Interactive terminal session</Dialog.Description>
              <Dialog.Close asChild><IconBtn label="Close shell"><X /></IconBtn></Dialog.Close>
            </div>
            <div className="min-h-0 flex-1">
              {shellFor && <SSHTerminalWidget widgetId={o.widgetId} sessionId={shellFor.sessionId} serverId={o.serverId} cmdToken={shellFor.token} cmdLabel={shellFor.label} takeOverOnMount />}
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root open={!!output} onOpenChange={open => { if (!open) setOutput(null); }}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-[60] bg-black/50" />
          <Dialog.Content className="fixed inset-2 z-[60] flex flex-col rounded-xl border border-border bg-card p-3 text-card-foreground shadow-xl sm:inset-8 lg:inset-x-[10%]">
            <div className="mb-2 flex items-center justify-between gap-2">
              <Dialog.Title className="truncate font-semibold">{output?.title}</Dialog.Title>
              <Dialog.Description className="sr-only">Output of the action</Dialog.Description>
              <Dialog.Close asChild><IconBtn label="Close"><X /></IconBtn></Dialog.Close>
            </div>
            <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words rounded bg-gray-950 p-2 font-mono text-[11px] leading-snug text-gray-100">{output?.text}</pre>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );

  return { busy, notice, setNotice, job, cancelJob: cancel, allowed, run, waitForJob, start, submit, dialogs };
}
