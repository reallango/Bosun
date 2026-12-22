'use client';

import { useCallback, useEffect, useState } from 'react';
import { CalendarClock, Check, Copy, Eye, KeyRound, Plus, Terminal, Trash2 } from 'lucide-react';
import { PageHeader } from '@/components/settings/PageHeader';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useToast } from '@/components/ui/toast';
import { DeleteConfirmDialog } from '@/components/dialogs/DeleteConfirmDialog';
import { LoadingSpinner } from '@/components/shared/LoadingSpinner';
import { useAuth } from '@/hooks/useAuth';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { apiAction } from '@/components/widgets/shared/ConfirmActionDialog';
import { cn } from '@/lib/utils';

interface Secret {
  name: string;
  description: string | null;
  server_id: string | null;
  created_by: { type: string; id: string; name: string } | null;
  allowed_sinks: string[];
  sink_grants?: Array<{ sink: string; expires_at: string }>;
  use_by: 'creator' | 'any_with_permission' | 'group';
  use_group: { id: string; name: string | null } | null;
  instance: string | null;
  max_uses: number | null;
  use_count: number;
  notify_on_use: boolean;
  expires_at: string | null;
  expired: boolean;
  purge_at: string | null;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
  length: number | null;
}

interface Server { id: string; name: string }
interface PermissionGroup { id: string; name: string }

/** A standing grant: a group may use a grant-only sink for secrets whose name matches the pattern, until it expires. */
interface StandingGrant {
  id: string;
  group_id: string;
  group_name: string | null;
  sink: string;
  name_pattern: string;
  server_id: string | null;
  expires_at: string;
  created_by: string;
  created_at: string;
}

/** The sinks a person must grant; a standing grant is the way to allow one in advance for unattended work. */
const GRANT_ONLY_SINK_OPTIONS = ['terminal.send'];
const STANDING_GRANT_MAX_DAYS = 30;

/** How a secret's use policy reads in the table and in the small-screen list. */
function policyLabel(secret: Secret): string {
  if (secret.use_by === 'group') return `Group: ${secret.use_group?.name ?? secret.use_group?.id ?? '(deleted)'}`;
  return secret.use_by === 'creator' ? 'Creator only' : 'Any permitted';
}

const API_USE_WARNING = 'Typing into a console, or hashing into a new VM login, can be read back by whoever controls that VM (e.g. by typing the password into a text editor and taking a screenshot). Only allow this for secrets that protect something the AI already controls.';

function when(value: string | null): string {
  if (!value) return '—';
  return new Date(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`).toLocaleString();
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const { toast } = useToast();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      toast('Copied', { variant: 'success' });
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast('Copy failed', { variant: 'error', description: 'Select the text and copy it manually.' });
    }
  };
  return (
    <Button type="button" variant="outline" size="sm" onClick={copy}>
      {copied ? <Check /> : <Copy />}
      {copied ? 'Copied' : 'Copy'}
    </Button>
  );
}

function NewSecretDialog({ open, onOpenChange, servers, groups, onCreated }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  servers: Server[];
  groups: PermissionGroup[];
  onCreated: (handle: string) => void;
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [serverId, setServerId] = useState('');
  const [useGroup, setUseGroup] = useState('');
  const [instance, setInstance] = useState('');
  const [mode, setMode] = useState<'generate' | 'manual'>('generate');
  const [value, setValue] = useState('');
  const [length, setLength] = useState('20');
  const [charset, setCharset] = useState<'alnum_symbols' | 'alnum'>('alnum_symbols');
  const [allowApiUse, setAllowApiUse] = useState(false);
  const [maxUses, setMaxUses] = useState('');
  const [expiresInHours, setExpiresInHours] = useState('');
  const [notifyOnUse, setNotifyOnUse] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setName(''); setDescription(''); setServerId(''); setUseGroup(''); setInstance(''); setMode('generate'); setValue('');
    setLength('20'); setCharset('alnum_symbols'); setAllowApiUse(false); setMaxUses(''); setExpiresInHours('');
    setNotifyOnUse(false); setError(null);
  }, [open]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if ((allowApiUse || useGroup) && !serverId) {
      setError(useGroup
        ? 'Pick a server: a secret shared with a group must be limited to one server.'
        : 'Pick a server: a secret that API keys may use must be limited to one server.');
      return;
    }
    const expiry = expiresInHours.trim() ? Number(expiresInHours) : undefined;
    if (expiry !== undefined && (!Number.isInteger(expiry) || expiry < 1 || expiry > 8760)) {
      setError('Expiry must be a whole number from 1 to 8760 hours.');
      return;
    }
    setSaving(true);
    try {
      const body: Record<string, unknown> = {
        name: name.trim(),
        description: description.trim() || undefined,
        server_id: serverId || undefined,
        instance: instance.trim() || undefined,
        use_by: allowApiUse && !useGroup ? 'any_with_permission' : 'creator',
        use_group: useGroup || undefined,
        notify_on_use: notifyOnUse,
        max_uses: maxUses ? Number(maxUses) : undefined,
        expires_in_hours: expiry,
      };
      if (mode === 'manual') body.value = value;
      else { body.length = Number(length); body.charset = charset; }
      const data = await apiAction(fetchWithAuth, '/api/secrets', 'POST', body) as { handle?: string; name?: string };
      onCreated(data?.handle ?? `secret:${data?.name ?? name.trim()}`);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="lg">
        <form onSubmit={submit}>
          <DialogHeader>
            <DialogTitle>New secret</DialogTitle>
            <DialogDescription>Bosun stores the value encrypted. An AI gets a handle (secret:&lt;name&gt;) and never sees the value.</DialogDescription>
          </DialogHeader>
          <DialogBody className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="secret-name">Name</Label>
              <Input id="secret-name" value={name} onChange={e => setName(e.target.value)} placeholder="vm/test-win11/bosun-test" required
                pattern="[a-z0-9][a-z0-9._/-]*" title="Lower-case letters, digits, dot, underscore, slash or dash" autoComplete="off" />
              <p className="text-xs text-muted-foreground">Lower-case letters, digits, dot, underscore, slash or dash; may carry a path.</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="secret-description">Description</Label>
              <Input id="secret-description" value={description} onChange={e => setDescription(e.target.value)} placeholder="What it is for" autoComplete="off" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="secret-server">Server</Label>
              <select id="secret-server" className="form-select" value={serverId} onChange={e => setServerId(e.target.value)}>
                <option value="">Any server</option>
                {servers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="secret-instance">Instance (optional)</Label>
              <Input id="secret-instance" value={instance} onChange={e => setInstance(e.target.value)} placeholder="lab-a"
                pattern="[a-z0-9][a-z0-9._-]{0,63}" title="Lower-case letters, digits, dot, underscore or dash; 1 to 64 characters" autoComplete="off" />
              <p className="text-xs text-muted-foreground">
                Label the secret with a test-lab instance id. It never changes who may use it; it lets that instance delete all of its secrets in one call.
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="secret-group">Share with a group (optional)</Label>
              {groups.length > 0 ? (
                <select id="secret-group" className="form-select" value={useGroup} onChange={e => { setUseGroup(e.target.value); if (e.target.value) setAllowApiUse(false); }}>
                  <option value="">Only me</option>
                  {groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
                </select>
              ) : (
                <Input id="secret-group" value={useGroup} onChange={e => { setUseGroup(e.target.value); if (e.target.value) setAllowApiUse(false); }}
                  placeholder="Group name or id" autoComplete="off" />
              )}
              <p className="text-xs text-muted-foreground">
                Everyone in the group can use it on its server, on the same terms as you. Pick a server above. Values are never shown.
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" variant={mode === 'generate' ? 'default' : 'outline'} onClick={() => setMode('generate')}>Generate a value</Button>
              <Button type="button" size="sm" variant={mode === 'manual' ? 'default' : 'outline'} onClick={() => setMode('manual')}>Enter a value</Button>
            </div>
            {mode === 'generate' ? (
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="secret-length">Length</Label>
                  <Input id="secret-length" type="number" min={12} max={128} value={length} onChange={e => setLength(e.target.value)} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="secret-charset">Characters</Label>
                  <select id="secret-charset" className="form-select" value={charset} onChange={e => setCharset(e.target.value as 'alnum_symbols' | 'alnum')}>
                    <option value="alnum_symbols">Letters, digits and symbols</option>
                    <option value="alnum">Letters and digits</option>
                  </select>
                </div>
              </div>
            ) : (
              <div className="space-y-1.5">
                <Label htmlFor="secret-value">Value</Label>
                <Input id="secret-value" type="password" value={value} onChange={e => setValue(e.target.value)} autoComplete="new-password" required />
                <p className="text-xs text-muted-foreground">The value is encrypted and never shown again; it cannot be read by an API key.</p>
              </div>
            )}
            <div className="space-y-2 rounded-md border p-3">
              <label className="flex items-start gap-2 text-sm">
                <input type="checkbox" className="mt-1" checked={allowApiUse} disabled={!!useGroup} onChange={e => setAllowApiUse(e.target.checked)} />
                <span>
                  <span className="font-medium">Allow AI/API-key use</span>
                  <span className="block text-xs text-muted-foreground">A secret made here is usable only by you. Tick this and pick a server to let an AI use it there.</span>
                </span>
              </label>
              {allowApiUse && <p className="rounded bg-amber-500/10 p-2 text-xs text-amber-800 dark:text-amber-300">{API_USE_WARNING}</p>}
            </div>
            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-1.5">
                <Label htmlFor="secret-max-uses">Maximum uses (optional)</Label>
                <Input id="secret-max-uses" type="number" min={1} max={100000} value={maxUses} onChange={e => setMaxUses(e.target.value)} placeholder="No limit" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="secret-expires">Expires in hours (optional)</Label>
                <Input id="secret-expires" type="number" min={1} max={8760} value={expiresInHours} onChange={e => setExpiresInHours(e.target.value)} placeholder="Never" />
              </div>
              <label className="flex items-center gap-2 self-end text-sm">
                <input type="checkbox" checked={notifyOnUse} onChange={e => setNotifyOnUse(e.target.checked)} />
                Notify me when this secret is used
              </label>
            </div>
            {error && <p className="text-sm text-destructive">{error}</p>}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" disabled={saving || !name.trim() || (mode === 'manual' && !value)}>{saving ? 'Creating…' : 'Create secret'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function NewStandingGrantDialog({ open, onOpenChange, groups, servers, onCreated }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  groups: PermissionGroup[];
  servers: Server[];
  onCreated: () => void;
}) {
  const [groupId, setGroupId] = useState('');
  const [sink, setSink] = useState(GRANT_ONLY_SINK_OPTIONS[0]);
  const [pattern, setPattern] = useState('');
  const [serverId, setServerId] = useState('');
  const [days, setDays] = useState('7');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setGroupId(''); setSink(GRANT_ONLY_SINK_OPTIONS[0]); setPattern(''); setServerId(''); setDays('7'); setError(null);
  }, [open]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const trimmed = pattern.trim();
    if (!trimmed) { setError('A name pattern is required, for example lab/*.'); return; }
    if (!trimmed.replace(/\*/g, '')) { setError('A pattern cannot be only "*": name at least part of the secret name, for example lab/*.'); return; }
    const count = Number(days);
    if (!Number.isInteger(count) || count < 1 || count > STANDING_GRANT_MAX_DAYS) {
      setError(`Days must be a whole number from 1 to ${STANDING_GRANT_MAX_DAYS}.`);
      return;
    }
    setSaving(true);
    try {
      await apiAction(fetchWithAuth, '/api/secret-standing-grants', 'POST', {
        group: groupId, sink, name_pattern: trimmed, server_id: serverId || undefined, days: count,
      });
      onCreated();
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form onSubmit={submit}>
          <DialogHeader>
            <DialogTitle>New standing grant</DialogTitle>
            <DialogDescription>
              Let a permission group use a grant-only sink for matching secrets, without a person granting each use.
              It lasts at most {STANDING_GRANT_MAX_DAYS} days and never changes who may use a secret.
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="grant-group">Group</Label>
              {groups.length > 0 ? (
                <select id="grant-group" className="form-select" value={groupId} onChange={e => setGroupId(e.target.value)} required>
                  <option value="">Pick a group</option>
                  {groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
                </select>
              ) : (
                <Input id="grant-group" value={groupId} onChange={e => setGroupId(e.target.value)} placeholder="Group name or id" required autoComplete="off" />
              )}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="grant-sink">Sink</Label>
              <select id="grant-sink" className="form-select" value={sink} onChange={e => setSink(e.target.value)}>
                {GRANT_ONLY_SINK_OPTIONS.map(s => <option key={s} value={s}>{s}</option>)}
              </select>
              <p className="text-xs text-muted-foreground">Only sinks that need a person&apos;s grant appear here.</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="grant-pattern">Name pattern</Label>
              <Input id="grant-pattern" value={pattern} onChange={e => setPattern(e.target.value)} placeholder="lab/*" required autoComplete="off" />
              <p className="text-xs text-muted-foreground">A secret name with &quot;*&quot; wildcards. &quot;*&quot; alone is refused.</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="grant-server">Server</Label>
              <select id="grant-server" className="form-select" value={serverId} onChange={e => setServerId(e.target.value)}>
                <option value="">Any server</option>
                {servers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="grant-days">Lasts for (days, 1 to {STANDING_GRANT_MAX_DAYS})</Label>
              <Input id="grant-days" type="number" min={1} max={STANDING_GRANT_MAX_DAYS} value={days} onChange={e => setDays(e.target.value)} />
            </div>
            {error && <p className="text-sm text-destructive">{error}</p>}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" disabled={saving || !groupId}>{saving ? 'Creating…' : 'Create grant'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export default function SecretsPage() {
  const [secrets, setSecrets] = useState<Secret[]>([]);
  const [servers, setServers] = useState<Server[]>([]);
  const [groups, setGroups] = useState<PermissionGroup[]>([]);
  const [loading, setLoading] = useState(true);
  const [newOpen, setNewOpen] = useState(false);
  const [createdHandle, setCreatedHandle] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<{ name: string; value: string; length: number; left: number } | null>(null);
  const [toDelete, setToDelete] = useState<Secret | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [expiryFor, setExpiryFor] = useState<Secret | null>(null);
  const [termFor, setTermFor] = useState<Secret | null>(null);
  const [termHours, setTermHours] = useState('1');
  const [termError, setTermError] = useState<string | null>(null);
  const [termBusy, setTermBusy] = useState(false);
  const [expiryHours, setExpiryHours] = useState('');
  const [expiryError, setExpiryError] = useState<string | null>(null);
  const [savingExpiry, setSavingExpiry] = useState(false);
  const [grants, setGrants] = useState<StandingGrant[]>([]);
  const [grantsLoading, setGrantsLoading] = useState(true);
  const [grantOpen, setGrantOpen] = useState(false);
  const [grantToDelete, setGrantToDelete] = useState<StandingGrant | null>(null);
  const [deletingGrant, setDeletingGrant] = useState(false);
  const { toast } = useToast();
  const { user, can, canAny } = useAuth();
  const isAdmin = user?.role === 'admin';

  const fetchSecrets = useCallback(async () => {
    try {
      const data = await apiAction(fetchWithAuth, '/api/secrets', 'GET') as { secrets?: Secret[] };
      setSecrets(data?.secrets ?? []);
    } catch (err) {
      toast('Failed to load secrets', { variant: 'error', description: err instanceof Error ? err.message : undefined });
    } finally {
      setLoading(false);
    }
  }, [toast]);

  const fetchGrants = useCallback(async () => {
    try {
      const data = await apiAction(fetchWithAuth, '/api/secret-standing-grants', 'GET') as { grants?: StandingGrant[] };
      setGrants(data?.grants ?? []);
    } catch (err) {
      toast('Failed to load standing grants', { variant: 'error', description: err instanceof Error ? err.message : undefined });
    } finally {
      setGrantsLoading(false);
    }
  }, [toast]);

  useEffect(() => { fetchSecrets(); }, [fetchSecrets]);
  useEffect(() => { if (isAdmin) fetchGrants(); }, [isAdmin, fetchGrants]);
  useEffect(() => {
    apiAction(fetchWithAuth, '/api/servers', 'GET')
      .then(data => setServers((data as { servers?: Server[] })?.servers ?? []))
      .catch(() => setServers([]));
  }, []);

  useEffect(() => {
    let cancelled = false;
    const apply = (list: PermissionGroup[]) => { if (!cancelled) setGroups(list); };
    // Full access may pick any group; everyone else picks from the groups they belong to.
    const url = user?.role === 'admin' ? '/api/permission-groups' : '/api/secret-groups';
    apiAction(fetchWithAuth, url, 'GET')
      .then(data => apply((data as { groups?: PermissionGroup[] })?.groups ?? []))
      .catch(() => apply([]));
    return () => { cancelled = true; };
  }, [user?.role]);

  useEffect(() => {
    if (!revealed) return;
    if (revealed.left <= 0) { setRevealed(null); return; }
    const t = setTimeout(() => setRevealed(r => r ? { ...r, left: r.left - 1 } : null), 1000);
    return () => clearTimeout(t);
  }, [revealed]);

  const reveal = async (secret: Secret) => {
    try {
      const data = await apiAction(fetchWithAuth, `/api/secrets/${secret.name}/reveal`, 'POST') as { name: string; value: string; length: number };
      setRevealed({ ...data, left: 30 });
    } catch (err) {
      toast('Failed to reveal secret', { variant: 'error', description: err instanceof Error ? err.message : undefined });
    }
  };

  const remove = async () => {
    if (!toDelete) return;
    setDeleting(true);
    try {
      await apiAction(fetchWithAuth, `/api/secrets/${toDelete.name}`, 'DELETE', { confirm: true });
      toast('Secret deleted', { variant: 'success' });
      setToDelete(null);
      fetchSecrets();
    } catch (err) {
      toast('Failed to delete secret', { variant: 'error', description: err instanceof Error ? err.message : undefined });
    } finally {
      setDeleting(false);
    }
  };

  const openExpiry = (secret: Secret) => {
    setExpiryFor(secret);
    setExpiryHours('');
    setExpiryError(null);
  };

  const saveExpiry = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!expiryFor) return;
    const raw = expiryHours.trim();
    const hours = raw ? Number(raw) : null;
    if (hours !== null && (!Number.isInteger(hours) || hours < 1 || hours > 8760)) {
      setExpiryError('Expiry must be a whole number from 1 to 8760 hours.');
      return;
    }
    setSavingExpiry(true);
    setExpiryError(null);
    try {
      await apiAction(fetchWithAuth, `/api/secrets/${expiryFor.name}`, 'PATCH', { expires_in_hours: hours });
      toast(expiryFor.expired ? 'Secret restored' : 'Expiry updated', { variant: 'success' });
      setExpiryFor(null);
      setExpiryHours('');
      fetchSecrets();
    } catch (err) {
      setExpiryError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingExpiry(false);
    }
  };

  const saveTerminalGrant = async (revoke: boolean) => {
    if (!termFor) return;
    const hours = Number(termHours);
    if (!revoke && (!Number.isInteger(hours) || hours < 1 || hours > 24)) {
      setTermError('Hours must be a whole number from 1 to 24.');
      return;
    }
    setTermBusy(true);
    setTermError(null);
    try {
      await apiAction(fetchWithAuth, `/api/secrets/${termFor.name}`, 'PATCH',
        revoke ? { revoke_sink: 'terminal.send' } : { grant_sink: 'terminal.send', hours });
      toast(revoke ? 'Terminal use revoked' : `Terminal use allowed for ${hours} h`, { variant: 'success' });
      setTermFor(null);
      fetchSecrets();
    } catch (err) {
      setTermError(err instanceof Error ? err.message : String(err));
    } finally {
      setTermBusy(false);
    }
  };

  const removeGrant = async () => {
    if (!grantToDelete) return;
    setDeletingGrant(true);
    try {
      await apiAction(fetchWithAuth, `/api/secret-standing-grants/${grantToDelete.id}`, 'DELETE');
      toast('Standing grant deleted', { variant: 'success' });
      setGrantToDelete(null);
      fetchGrants();
    } catch (err) {
      toast('Failed to delete standing grant', { variant: 'error', description: err instanceof Error ? err.message : undefined });
    } finally {
      setDeletingGrant(false);
    }
  };

  const mayUse = canAny('secrets.use');
  const mayManage = canAny('secrets.manage');
  const isMine = (s: Secret) => !!user && s.created_by?.type === 'user' && s.created_by.id === user.id;
  const canChangeSecret = (s: Secret) => can('secrets.manage', s.server_id) || (isMine(s) && can('secrets.use', s.server_id));

  return (
    <>
      <PageHeader
        title="Secrets"
        description="Values Bosun keeps encrypted and an AI uses by handle, so they never appear in a conversation or a log."
        actions={mayUse ? <Button size="lg" onClick={() => setNewOpen(true)}><Plus />New secret</Button> : undefined}
      />
      <Card>
        <CardHeader><CardTitle>Secrets</CardTitle></CardHeader>
        <CardContent>
          {loading ? <LoadingSpinner /> : secrets.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">
              {mayUse ? 'No secrets. Create one to give an AI a handle it can use without seeing the value.' : 'No secrets you may see.'}
            </p>
          ) : (
            <>
              <ul className="divide-y md:hidden">
                {secrets.map(s => (
                  <li key={s.name} className="flex items-start gap-3 py-3">
                    <KeyRound className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center gap-2">
                        <div className="truncate font-mono text-sm">{s.name}</div>
                        {s.instance && (
                          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground" title={`Instance ${s.instance}`}>
                            {s.instance}
                          </span>
                        )}
                      </div>
                      {s.description && <div className="text-xs text-muted-foreground">{s.description}</div>}
                      <div className="text-xs text-muted-foreground">
                        {s.server_id ? servers.find(x => x.id === s.server_id)?.name ?? s.server_id : 'Any server'}
                        {' · '}{policyLabel(s)}
                        {s.max_uses !== null ? ` · ${s.use_count}/${s.max_uses} uses` : ''}
                        {' · '}{s.expired ? (
                          <span className="text-destructive">expired, deleted after {when(s.purge_at)}</span>
                        ) : s.expires_at ? `expires ${when(s.expires_at)}` : 'no expiry'}
                      </div>
                      <div className="text-xs text-muted-foreground">Created by {s.created_by?.name ?? '—'} · last used {when(s.last_used_at)}</div>
                    </div>
                    <div className="flex shrink-0 gap-1">
                      {mayManage && can('secrets.manage', s.server_id) && (
                        <Button variant="ghost" size="icon-lg" onClick={() => reveal(s)} aria-label={`Reveal ${s.name}`}><Eye /></Button>
                      )}
                      {canChangeSecret(s) && (
                        <Button variant="ghost" size="icon-lg" onClick={() => openExpiry(s)} aria-label={`${s.expired ? 'Restore' : 'Change expiry'} ${s.name}`} title={s.expired ? 'Restore' : 'Change expiry'}><CalendarClock /></Button>
                      )}
                      {canChangeSecret(s) && (
                        <Button variant="ghost" size="icon-lg" onClick={() => setToDelete(s)} aria-label={`Delete ${s.name}`}><Trash2 className="text-destructive" /></Button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
              <div className="hidden md:block">
                <Table className="table-fixed">
                  <colgroup>
                    <col className="w-[35%]" />
                    <col className="w-[14%]" />
                    <col className="w-[14%]" />
                    <col className="w-[22%]" />
                    <col className="w-[15%]" />
                  </colgroup>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Name</TableHead>
                      <TableHead>Server</TableHead>
                      <TableHead>Use policy</TableHead>
                      <TableHead>Last used / expires</TableHead>
                      <TableHead className="text-right"><span className="sr-only">Actions</span></TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {secrets.map(s => (
                      <TableRow key={s.name}>
                        <TableCell className="whitespace-normal">
                          <div className="flex items-center gap-2">
                            <div className="truncate font-mono text-xs" title={s.name}>{s.name}</div>
                            {s.instance && (
                              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground" title={`Instance ${s.instance}`}>
                                {s.instance}
                              </span>
                            )}
                          </div>
                          {s.description && <div className="truncate text-xs text-muted-foreground">{s.description}</div>}
                          <div className="truncate text-xs text-muted-foreground">{s.created_by?.name ?? '—'} · {when(s.created_at)}</div>
                        </TableCell>
                        <TableCell className="truncate text-xs" title={s.server_id ? servers.find(x => x.id === s.server_id)?.name ?? s.server_id : 'Any server'}>
                          {s.server_id ? servers.find(x => x.id === s.server_id)?.name ?? s.server_id : 'Any server'}
                        </TableCell>
                        <TableCell className="whitespace-normal text-xs">
                          <span className={cn('rounded px-1.5 py-0.5', s.use_by === 'creator' ? 'bg-muted text-muted-foreground' : 'bg-amber-500/15 text-amber-800 dark:text-amber-300')}>
                            {policyLabel(s)}
                          </span>
                          {s.max_uses !== null && <div className="mt-1 text-muted-foreground">{s.use_count}/{s.max_uses} uses</div>}
                          {s.notify_on_use && <div className="mt-1 text-muted-foreground">Notifies on use</div>}
                        </TableCell>
                        <TableCell className="whitespace-normal text-xs">
                          <div>{when(s.last_used_at)}</div>
                          {(s.sink_grants ?? []).map(g => (
                            <div key={g.sink} className="mt-1 text-amber-800 dark:text-amber-300">{g.sink} allowed until {when(g.expires_at)}</div>
                          ))}
                          {s.expired ? (
                            <div className="mt-1 flex flex-wrap items-center gap-1 text-destructive">
                              <span className="rounded bg-destructive/15 px-1.5 py-0.5 font-medium">Expired</span>
                              <span>deleted after {when(s.purge_at)}</span>
                            </div>
                          ) : (
                            <div className="text-muted-foreground">{s.expires_at ? `expires ${when(s.expires_at)}` : 'no expiry'}</div>
                          )}
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="flex justify-end gap-1">
                            {mayManage && can('secrets.manage', s.server_id) && (
                              <Button variant="ghost" size="icon-sm" onClick={() => reveal(s)} aria-label={`Reveal ${s.name}`} title="Reveal"><Eye /></Button>
                            )}
                            {mayManage && can('secrets.manage', s.server_id) && (
                              <Button variant="ghost" size="icon-sm" onClick={() => { setTermFor(s); setTermHours('1'); setTermError(null); }} aria-label={`Terminal use of ${s.name}`} title="Allow use at terminal password prompts"><Terminal /></Button>
                            )}
                            {canChangeSecret(s) && (
                              <Button variant="ghost" size="icon-sm" onClick={() => openExpiry(s)} aria-label={`${s.expired ? 'Restore' : 'Change expiry'} ${s.name}`} title={s.expired ? 'Restore' : 'Change expiry'}><CalendarClock /></Button>
                            )}
                            {canChangeSecret(s) && (
                              <Button variant="ghost" size="icon-sm" onClick={() => setToDelete(s)} aria-label={`Delete ${s.name}`} title="Delete"><Trash2 className="text-destructive" /></Button>
                            )}
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {isAdmin && (
        <Card>
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CardTitle>Standing grants</CardTitle>
              <Button size="sm" variant="outline" onClick={() => setGrantOpen(true)}><Plus />New standing grant</Button>
            </div>
          </CardHeader>
          <CardContent>
            <p className="mb-3 text-sm text-muted-foreground">
              Let a permission group use a grant-only sink (for example terminal.send) for secrets whose name matches a
              pattern, so unattended work does not need a person to grant each use. It never changes who may use a secret.
            </p>
            {grantsLoading ? <LoadingSpinner /> : grants.length === 0 ? (
              <p className="py-4 text-center text-sm text-muted-foreground">No standing grants.</p>
            ) : (
              <ul className="divide-y">
                {grants.map(g => (
                  <li key={g.id} className="flex items-start gap-3 py-3">
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="truncate text-sm font-medium">{g.group_name ?? g.group_id}</div>
                      <div className="text-xs text-muted-foreground">
                        <span className="font-mono">{g.sink}</span> for <span className="font-mono">{g.name_pattern}</span>
                        {' · '}{g.server_id ? servers.find(x => x.id === g.server_id)?.name ?? g.server_id : 'Any server'}
                        {' · '}expires {when(g.expires_at)}
                      </div>
                    </div>
                    <Button variant="ghost" size="icon-lg" onClick={() => setGrantToDelete(g)}
                      aria-label={`Delete standing grant for ${g.group_name ?? g.group_id}`}><Trash2 className="text-destructive" /></Button>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      )}

      <NewSecretDialog open={newOpen} onOpenChange={setNewOpen} servers={servers} groups={groups} onCreated={handle => { setCreatedHandle(handle); fetchSecrets(); }} />

      <NewStandingGrantDialog open={grantOpen} onOpenChange={setGrantOpen} groups={groups} servers={servers} onCreated={fetchGrants} />

      <Dialog open={!!createdHandle} onOpenChange={open => !open && setCreatedHandle(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Secret created</DialogTitle>
            <DialogDescription>Give the AI this handle. The value itself is never shown.</DialogDescription>
          </DialogHeader>
          <DialogBody>
            <pre className="overflow-auto rounded-md bg-muted p-3 font-mono text-sm">{createdHandle}</pre>
          </DialogBody>
          <DialogFooter>
            {createdHandle && <CopyButton text={createdHandle} />}
            <Button onClick={() => setCreatedHandle(null)}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!revealed} onOpenChange={open => !open && setRevealed(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Secret {revealed?.name}</DialogTitle>
            <DialogDescription>Hides in {revealed?.left ?? 0} s. Revealing is written to the audit log.</DialogDescription>
          </DialogHeader>
          <DialogBody>
            <pre className="overflow-auto rounded-md bg-muted p-3 font-mono text-sm">{revealed?.value}</pre>
          </DialogBody>
          <DialogFooter>
            {revealed && <CopyButton text={revealed.value} />}
            <Button onClick={() => setRevealed(null)}>Hide now</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!termFor} onOpenChange={open => { if (!open) { setTermFor(null); setTermError(null); } }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Terminal use of {termFor?.name}</DialogTitle>
            <DialogDescription>
              Let the AI type this secret at a password prompt in a terminal session, for a limited time. Bosun types it only where the
              program asks for a password, never shows it, and hides it in everything the terminal returns. Every use is audited.
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="space-y-2">
            {(termFor?.sink_grants ?? []).map(g => <p key={g.sink} className="text-sm">Currently allowed until {when(g.expires_at)}.</p>)}
            <Label htmlFor="term-hours">Allow for (hours, 1 to 24)</Label>
            <Input id="term-hours" type="number" min={1} max={24} value={termHours} onChange={e => setTermHours(e.target.value)} />
            {termError && <p className="text-sm text-destructive">{termError}</p>}
          </DialogBody>
          <DialogFooter>
            {(termFor?.sink_grants ?? []).length > 0 && <Button variant="outline" disabled={termBusy} onClick={() => saveTerminalGrant(true)}>Revoke now</Button>}
            <Button disabled={termBusy} onClick={() => saveTerminalGrant(false)}>Allow</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!expiryFor} onOpenChange={open => { if (!open) { setExpiryFor(null); setExpiryError(null); } }}>
        <DialogContent>
          <form onSubmit={saveExpiry}>
            <DialogHeader>
              <DialogTitle>{expiryFor?.expired ? 'Restore secret' : 'Change expiry'}</DialogTitle>
              <DialogDescription>
                {expiryFor?.expired
                  ? 'This secret is expired. Set a new expiry to make it usable again, or leave the field empty to remove the expiry.'
                  : 'Set a new expiry counted from now, or leave the field empty to remove the expiry.'}
              </DialogDescription>
            </DialogHeader>
            <DialogBody className="space-y-3">
              <div className="truncate font-mono text-sm">{expiryFor?.name}</div>
              <div className="space-y-1.5">
                <Label htmlFor="secret-expiry-hours">Expires in hours (optional)</Label>
                <Input id="secret-expiry-hours" type="number" min={1} max={8760} value={expiryHours}
                  onChange={e => setExpiryHours(e.target.value)} placeholder="No expiry" />
                <p className="text-xs text-muted-foreground">Leave empty for no expiry.</p>
              </div>
              {expiryError && <p className="text-sm text-destructive">{expiryError}</p>}
            </DialogBody>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setExpiryFor(null)}>Cancel</Button>
              <Button type="submit" disabled={savingExpiry}>{savingExpiry ? 'Saving…' : 'Save'}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <DeleteConfirmDialog
        title="Delete secret?"
        confirmLabel="Delete"
        widgetTitle={toDelete?.name ?? ''}
        open={!!toDelete}
        loading={deleting}
        onOpenChange={open => !open && setToDelete(null)}
        onConfirm={remove}
      />

      <DeleteConfirmDialog
        title="Delete standing grant?"
        confirmLabel="Delete"
        widgetTitle={grantToDelete ? `${grantToDelete.sink} for ${grantToDelete.name_pattern}` : ''}
        open={!!grantToDelete}
        loading={deletingGrant}
        onOpenChange={open => !open && setGrantToDelete(null)}
        onConfirm={removeGrant}
      />
    </>
  );
}
