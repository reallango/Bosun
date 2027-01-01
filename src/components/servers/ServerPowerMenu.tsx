'use client';

import { useState } from 'react';
import { Loader2, Power, RotateCw, Zap } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useToast } from '@/components/ui/toast';
import { useAuth } from '@/hooks/useAuth';
import { ConfirmActionDialog } from '@/components/widgets/shared/ConfirmActionDialog';
import { powerServer, isBusyRefusal, mayOverrideBusy, type PowerAction, type ApiActionError } from '@/lib/api/power';
import { useWakeServer } from './WakeButton';
import { HostBusyDialog } from './HostBusyDialog';

interface ServerPowerMenuProps {
  serverId: string;
  serverName: string;
  className?: string;
}

const COPY: Record<PowerAction, { title: (n: string) => string; description: (n: string) => string; confirm: string; done: (n: string) => string; failed: (n: string) => string }> = {
  restart: {
    title: n => `Restart ${n}?`,
    description: n => `${n} will reboot. Running services and sessions on it are interrupted and it is unreachable until it is back up. This action will be logged.`,
    confirm: 'Restart',
    done: n => `Restart sent to ${n}`,
    failed: n => `Could not restart ${n}`,
  },
  shutdown: {
    title: n => `Shut down ${n}?`,
    description: n => `${n} will power off. It stays off until it is started again, for example with Wake-on-LAN or at the machine. This action will be logged.`,
    confirm: 'Shut down',
    done: n => `Shutdown sent to ${n}`,
    failed: n => `Could not shut down ${n}`,
  },
};

/**
 * Power menu for a server (operator+): Wake, Restart and Shut down. Restart and
 * shut down ask for confirmation first.
 */
export function ServerPowerMenu({ serverId, serverName, className }: ServerPowerMenuProps) {
  const { toast } = useToast();
  const { can, user } = useAuth();
  const { wake, waking, installDialog } = useWakeServer(serverId, serverName);
  const [pending, setPending] = useState<PowerAction | null>(null);
  /** A restart or shut down the busy guard refused; the dialog offers the override to someone who may. */
  const [busy, setBusy] = useState<{ action: PowerAction; reason: string; unknown: boolean } | null>(null);
  // Each item needs its own permission for this server; with none of them there is no menu.
  const canWake = can('power.wake', serverId);
  const canRestart = can('power.restart', serverId);
  const canShutdown = can('power.shutdown', serverId);
  if (!canWake && !canRestart && !canShutdown) return null;

  const name = serverName || 'server';
  const copy = pending ? COPY[pending] : null;
  const done = (action: PowerAction) => toast(COPY[action].done(name), { variant: 'success', description: 'The server will go offline shortly.' });
  // The override needs Full access and the permission the action itself needs (the server checks both again).
  const mayOverride = (action: PowerAction) => mayOverrideBusy(user?.role, can(action === 'restart' ? 'power.restart' : 'power.shutdown', serverId));

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="icon-lg" className={className} aria-label={`Power options for ${name}`} title="Power" disabled={waking}>
            {waking ? <Loader2 className="animate-spin" aria-hidden /> : <Power aria-hidden />}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          {canWake && (
            <DropdownMenuItem onSelect={() => { void wake(); }}>
              <Zap />
              Wake
            </DropdownMenuItem>
          )}
          {canRestart && (
            <DropdownMenuItem onSelect={() => setPending('restart')}>
              <RotateCw />
              Restart
            </DropdownMenuItem>
          )}
          {canShutdown && (canWake || canRestart) && <DropdownMenuSeparator />}
          {canShutdown && (
            <DropdownMenuItem variant="destructive" onSelect={() => setPending('shutdown')}>
              <Power />
              Shut down
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>

      <ConfirmActionDialog
        open={!!pending}
        onOpenChange={o => { if (!o) setPending(null); }}
        title={copy ? copy.title(name) : ''}
        description={copy ? copy.description(name) : ''}
        confirmLabel={copy?.confirm ?? ''}
        destructive
        onConfirm={async () => {
          if (!pending) return;
          try {
            await powerServer(serverId, pending);
          } catch (err) {
            // A busy host is not an error to report: it is a question, and only some people may answer it.
            if (isBusyRefusal(err)) {
              setBusy({ action: pending, reason: err instanceof Error ? err.message : String(err), unknown: (err as ApiActionError).code === 'HOST_BUSY_UNKNOWN' });
              return;
            }
            toast(COPY[pending].failed(name), { variant: 'error', description: err instanceof Error ? err.message : String(err) });
            throw err;
          }
          done(pending);
        }}
      />
      <HostBusyDialog
        open={!!busy}
        onOpenChange={o => { if (!o) setBusy(null); }}
        serverName={name}
        reason={busy?.reason ?? null}
        unknown={busy?.unknown}
        canOverride={!!busy && mayOverride(busy.action)}
        what={busy?.action === 'shutdown' ? `shutting ${name} down` : `restarting ${name}`}
        onOverride={async typed => {
          if (!busy) return;
          await powerServer(serverId, busy.action, { override_busy: true, override_text: typed });
          done(busy.action);
        }}
      />
      {installDialog}
    </>
  );
}
