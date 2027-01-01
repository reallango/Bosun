'use client';

import { useEffect, useState } from 'react';
import { AlertTriangle, HelpCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ConfirmActionDialog } from '@/components/widgets/shared/ConfirmActionDialog';

interface HostBusyDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  serverName: string;
  /** The plain-words reason the API gave (already stripped of control characters and capped). */
  reason: string | null;
  /** A guard could not tell (HOST_BUSY_UNKNOWN) instead of reporting the host busy. */
  unknown?: boolean;
  /** Whether this person may override: Full access and the action's own permission. */
  canOverride: boolean;
  /** What was blocked, in plain words: "restart the server", "install the updates". */
  what: string;
  /** Called with the typed server name when the person confirms the override. */
  onOverride: (typed: string) => Promise<void> | void;
}

/** What the busy dialog says, and whether the override is offered at all. Pure, so it is testable without a DOM. */
export interface HostBusyView {
  title: string;
  description: string;
  /** The reason, as text (never HTML): the API already stripped control characters and capped it. */
  reason: string;
  footer: string;
  /** What the override step says about the check it skips. Worded for a restart, a shut down and a widget action alike. */
  overrideNote: string;
  /** "Do it anyway" is offered only to someone who may override. */
  showOverride: boolean;
}

export function hostBusyView(opts: { serverName: string; reason: string | null; unknown?: boolean; canOverride: boolean; what: string }): HostBusyView {
  const name = opts.serverName || 'server';
  return {
    title: opts.unknown ? 'Bosun cannot tell whether the server is busy' : 'The server is busy',
    description: opts.unknown
      ? `A widget could not answer before ${opts.what}, so Bosun did nothing on ${name}.`
      : `A widget on ${name} reports work in progress, so Bosun did nothing before ${opts.what}.`,
    reason: opts.reason || 'No reason was given.',
    footer: opts.canOverride
      ? 'Nothing was run on the server. Try again when the work has finished. If the check itself is wrong (its service may have crashed), you can override it below.'
      : 'Nothing was run on the server. Try again when the work has finished.',
    overrideNote: `Work in progress on ${name} can be destroyed. The override is logged with your name. Only this check is skipped: Bosun still asks for the usual permission and confirmation before it does anything.`,
    showOverride: opts.canOverride,
  };
}

/**
 * A host that is busy (or whose guard cannot tell) refused a restart or a disruptive action. The reason is shown as
 * text; "Do it anyway" is a separate step that only a person with Full access sees, requires the server name, and is
 * styled as destructive and never the default button.
 */
export function HostBusyDialog({
  open, onOpenChange, serverName, reason, unknown, canOverride, what, onOverride,
}: HostBusyDialogProps) {
  const [overrideOpen, setOverrideOpen] = useState(false);

  useEffect(() => {
    if (!open) setOverrideOpen(false);
  }, [open]);

  const name = serverName || 'server';
  const view = hostBusyView({ serverName, reason, unknown, canOverride, what });
  return (
    <>
      <Dialog open={open && !overrideOpen} onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              {unknown
                ? <HelpCircle className="h-5 w-5 text-amber-500" aria-hidden />
                : <AlertTriangle className="h-5 w-5 text-amber-500" aria-hidden />}
              {view.title}
            </DialogTitle>
            <DialogDescription>{view.description}</DialogDescription>
          </DialogHeader>
          <DialogBody>
            <p className="whitespace-pre-wrap break-words rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
              {view.reason}
            </p>
            <p className="mt-3 text-sm text-muted-foreground">{view.footer}</p>
          </DialogBody>
          <DialogFooter>
            {/* Never the default: Close takes focus and Enter. */}
            <Button variant="outline" autoFocus onClick={() => onOpenChange(false)}>Close</Button>
            {view.showOverride && (
              <Button variant="destructive" onClick={() => setOverrideOpen(true)}>Do it anyway…</Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {view.showOverride && (
        <ConfirmActionDialog
          open={open && overrideOpen}
          onOpenChange={o => { if (!o) { setOverrideOpen(false); onOpenChange(false); } }}
          title={`Override the busy check on ${name}?`}
          description={<>{reason ? `${reason} ` : ''}{view.overrideNote}</>}
          confirmLabel="Do it anyway"
          destructive
          requireText={name}
          onConfirm={async () => { await onOverride(name); onOpenChange(false); }}
        />
      )}
    </>
  );
}
