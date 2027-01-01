'use client';

import { useEffect, useState } from 'react';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import type { PackageChoice, PackageRollbackItem } from '@/lib/widgets/package-rollback';
import { cn } from '@/lib/utils';

export interface RollbackPackagePreview {
  target: string;
  targetApiLevel: number | null;
  packages: PackageRollbackItem[];
}

/** What the page knows about the database version the rollback target supports. */
export interface RollbackSchema {
  /** The commit the rollback goes to. */
  commit: string;
  /** The database schema version that build supports, or null when nothing says. */
  target: number | null;
  /** The database's current schema version, or null when it could not be read. */
  current: number | null;
  /** True when that build cannot open the current database. */
  blocked: boolean;
  /** The refusal or the warning. */
  message: string | null;
}

interface RollbackDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  targetShort: string;
  preview: RollbackPackagePreview | null;
  /** The database version the target build supports (null when nothing is known). */
  schema: RollbackSchema | null;
  busy: boolean;
  /** Starts the rollback; throws (with a message) when the API refuses it, so the dialog can stay open. */
  onRollback: (packages: PackageChoice) => Promise<void>;
}

const version = (v: string | null) => v ?? '—';

/**
 * The rollback confirmation. It asks whether the widget packages go back too (default no) and, when the answer is no
 * but some installed package needs a newer widget API level than the target build has, lists those packages and
 * offers to roll back only those or to ignore the warning.
 */
export function RollbackDialog({ open, onOpenChange, targetShort, preview, schema, busy, onRollback }: RollbackDialogProps) {
  const [alsoPackages, setAlsoPackages] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) { setAlsoPackages(false); setRunning(false); setError(null); }
  }, [open]);

  const incompatible = preview?.packages.filter(p => p.incompatible) ?? [];
  const restorable = preview?.packages.filter(p => p.canRestore) ?? [];
  const restorableIncompatible = incompatible.filter(p => p.canRestore);
  const working = busy || running;
  const blocked = !!schema?.blocked;

  const run = async (choice: PackageChoice) => {
    setRunning(true);
    setError(null);
    try {
      await onRollback(choice);
      onOpenChange(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={value => { if (!working) onOpenChange(value); }}>
      <DialogContent size="md" role="alertdialog">
        <DialogHeader>
          <DialogTitle className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 size-5 shrink-0 text-destructive" aria-hidden />
            <span>Roll back to {targetShort}?</span>
          </DialogTitle>
          <DialogDescription asChild>
            <div className="break-words">
              Every node goes back to <span className="font-mono">{targetShort}</span> one at a time (this node last).
              The database is backed up first and is not restored, so changes the newer version made to the data stay.
            </div>
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-3 text-sm">
          {schema?.message && (
            <p
              role={blocked ? 'alert' : undefined}
              className={cn(
                'rounded-md border px-2 py-1.5 text-xs',
                blocked ? 'border-destructive/30 bg-destructive/10 text-destructive' : 'border-warning/40 bg-warning/10',
              )}
            >
              {schema.message}
            </p>
          )}
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              className="mt-1 size-4"
              checked={alsoPackages}
              onChange={event => setAlsoPackages(event.target.checked)}
              disabled={working}
            />
            <span>
              Also roll back widget packages to the versions installed before the update?
              <span className="block text-xs text-muted-foreground">
                {restorable.length
                  ? `${restorable.length} package${restorable.length === 1 ? '' : 's'} can be put back; packages with no saved copy are skipped.`
                  : 'No package has a saved copy of an earlier version, so nothing would change.'}
              </span>
            </span>
          </label>

          {alsoPackages && (
            <p className="text-xs text-muted-foreground">
              Every installed package goes back to the version recorded when the update started.
            </p>
          )}

          {!alsoPackages && incompatible.length > 0 && (
            <div className="space-y-1 rounded-md border border-warning/40 bg-warning/10 p-2 text-xs">
              <div className="font-medium">
                These installed widget packages need a newer widget API level than {targetShort} has:
              </div>
              <ul className="list-disc pl-5">
                {incompatible.map(p => (
                  <li key={p.id}>
                    <span className="font-medium">{p.name}</span> {p.installedVersion}
                    {' '}(needs level {p.requiredApi}; had {version(p.previousVersion)})
                    {!p.canRestore && <span className="text-muted-foreground"> — {p.reason}</span>}
                  </li>
                ))}
              </ul>
              <p>Roll back only these packages, or ignore the warning and continue.</p>
            </div>
          )}

          {error && (
            <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1.5 text-sm text-destructive">
              {error}
            </p>
          )}
        </DialogBody>
        <DialogFooter className="flex-wrap">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={working}>Cancel</Button>
          {alsoPackages ? (
            <Button variant="destructive" onClick={() => void run('all')} disabled={working || blocked}>
              {working && <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden />}
              Roll back Bosun and all widget packages
            </Button>
          ) : incompatible.length > 0 ? (
            <>
              <Button variant="outline" onClick={() => void run('none')} disabled={working || blocked}>
                Ignore and continue
              </Button>
              <Button
                variant="destructive"
                onClick={() => void run(restorableIncompatible.map(p => p.id))}
                disabled={working || blocked || restorableIncompatible.length === 0}
              >
                {working && <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden />}
                Roll back these widgets
              </Button>
            </>
          ) : (
            <Button variant="destructive" onClick={() => void run('none')} disabled={working || blocked}>
              {working && <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden />}
              Roll back to {targetShort}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
