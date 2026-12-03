'use client';

import { useCallback, useEffect, useState } from 'react';
import { Bell, Send, ShieldAlert, Unlink } from 'lucide-react';
import { PageHeader } from '@/components/settings/PageHeader';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useToast } from '@/components/ui/toast';
import { useAuth } from '@/hooks/useAuth';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { readJson } from '@/lib/api/readJson';
import { hasRole } from '@/lib/auth/levels';

interface Admin {
  id: string;
  username: string;
  totp_enabled: boolean;
}

interface Events {
  access_requests: boolean;
  access_decisions: boolean;
  alerts: boolean;
  server_status: boolean;
  bosun_updates: boolean;
  widget_updates: boolean;
  task_failures: boolean;
  min_severity: 'warning' | 'critical';
}

interface Settings {
  enabled: boolean;
  server_url: string;
  topic: string;
  auth_type: 'token' | 'user';
  username: string;
  has_token: boolean;
  has_password: boolean;
  public_url: string;
  decide_as_user_id: string;
  require_totp: boolean;
  events: Events;
  decide_as_totp_missing: boolean;
  admins: Admin[];
}

type ApiResult<T> = { data?: T; error?: { message?: string } };

const EVENT_LABELS: Array<{ key: keyof Omit<Events, 'min_severity'>; label: string; hint?: string }> = [
  { key: 'access_requests', label: 'Access requests', hint: 'with Approve / Deny buttons' },
  { key: 'access_decisions', label: 'Access decisions (approved, denied, expired)' },
  { key: 'alerts', label: 'Alert rules firing' },
  { key: 'server_status', label: 'Server offline and back online' },
  { key: 'bosun_updates', label: 'Bosun updates (available, finished, failed)' },
  { key: 'widget_updates', label: 'Widget package updates and automatic upgrades' },
  { key: 'task_failures', label: 'Failed scheduled tasks and widget jobs' },
];

export default function NotificationsSettingsPage() {
  const { user } = useAuth();
  const { toast } = useToast();
  const [s, setS] = useState<Settings | null>(null);
  const [token, setToken] = useState('');
  const [password, setPassword] = useState('');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const j = await readJson<ApiResult<Settings>>(await fetchWithAuth('/api/settings/notifications'));
      if (!j.data) throw new Error(j.error?.message || 'Failed to load');
      setS(j.data);
    } catch (err) {
      toast('Failed to load phone notification settings', { variant: 'error', description: err instanceof Error ? err.message : undefined });
    }
  }, [toast]);

  useEffect(() => { load(); }, [load]);

  const set = (patch: Partial<Settings>) => setS(cur => (cur ? { ...cur, ...patch } : cur));
  const setEvent = (key: keyof Omit<Events, 'min_severity'>, value: boolean) =>
    setS(cur => (cur ? { ...cur, events: { ...cur.events, [key]: value } } : cur));

  const save = async (extra: Record<string, unknown> = {}) => {
    if (!s) return;
    setSaving(true);
    try {
      const body: Record<string, unknown> = {
        enabled: s.enabled, server_url: s.server_url, topic: s.topic, auth_type: s.auth_type, username: s.username,
        public_url: s.public_url, decide_as_user_id: s.decide_as_user_id, require_totp: s.require_totp, events: s.events, ...extra,
      };
      if (token) body.token = token;
      if (password) body.password = password;
      const res = await fetchWithAuth('/api/settings/notifications', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const j = await readJson<ApiResult<Settings>>(res);
      if (!res.ok || !j.data) throw new Error(j.error?.message || `HTTP ${res.status}`);
      setS(j.data);
      setToken('');
      setPassword('');
      toast('Phone notification settings saved', { variant: 'success' });
    } catch (err) {
      toast('Could not save phone notification settings', { variant: 'error', description: err instanceof Error ? err.message : undefined });
    } finally {
      setSaving(false);
    }
  };

  const sendTest = async () => {
    setTesting(true);
    setTestError(null);
    try {
      const res = await fetchWithAuth('/api/settings/notifications/test', { method: 'POST' });
      const j = await readJson<ApiResult<{ sent: boolean }>>(res);
      if (!res.ok) throw new Error(j.error?.message || `HTTP ${res.status}`);
      toast('Test push sent', { variant: 'success', description: 'Check the ntfy app on your phone.' });
    } catch (err) {
      setTestError(err instanceof Error ? err.message : 'Sending failed');
    } finally {
      setTesting(false);
    }
  };

  const revokeLinks = async () => {
    setRevoking(true);
    try {
      const res = await fetchWithAuth('/api/settings/notifications/revoke-links', { method: 'POST' });
      const j = await readJson<ApiResult<{ revoked: number }>>(res);
      if (!res.ok) throw new Error(j.error?.message || `HTTP ${res.status}`);
      toast('Phone links revoked', { variant: 'success', description: `${j.data?.revoked ?? 0} outstanding link(s) are now invalid.` });
    } catch (err) {
      toast('Could not revoke phone links', { variant: 'error', description: err instanceof Error ? err.message : undefined });
    } finally {
      setRevoking(false);
    }
  };

  if (!hasRole(user?.role, 'admin')) {
    return <PageHeader title="Notifications" description="Only Full access users can change phone notifications." />;
  }

  return (
    <>
      <PageHeader title="Notifications" description="Push alerts to your phone through a self-hosted ntfy server, and approve access requests from the notification." />
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Bell className="size-4" aria-hidden /> Phone notifications (ntfy)</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4 text-sm">
          {!s ? (
            <p className="text-muted-foreground">Loading…</p>
          ) : (
            <form className="space-y-4" onSubmit={e => { e.preventDefault(); save(); }}>
              <p className="text-muted-foreground">
                Bosun publishes to a topic on your ntfy server. The Approve / Deny buttons open a page on this Bosun
                install; that page works once and expires after an hour.
              </p>
              <fieldset disabled={saving} className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="ntfy-enabled">Phone notifications</Label>
                  <select id="ntfy-enabled" className="form-select" value={s.enabled ? 'true' : 'false'}
                    onChange={e => set({ enabled: e.target.value === 'true' })}>
                    <option value="false">Disabled</option>
                    <option value="true">Enabled</option>
                  </select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="ntfy-topic">Topic</Label>
                  <Input id="ntfy-topic" value={s.topic} placeholder="Bosun"
                    onChange={e => set({ topic: e.target.value })} />
                  <p className="text-xs text-muted-foreground">Letters, digits, dashes and underscores (1-64).</p>
                </div>
                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor="ntfy-server">ntfy server URL</Label>
                  <Input id="ntfy-server" type="url" value={s.server_url} placeholder="https://ntfy.example.com"
                    onChange={e => set({ server_url: e.target.value })} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="ntfy-auth">Authentication</Label>
                  <select id="ntfy-auth" className="form-select" value={s.auth_type}
                    onChange={e => set({ auth_type: e.target.value as Settings['auth_type'] })}>
                    <option value="token">Access token</option>
                    <option value="user">Username and password</option>
                  </select>
                </div>
                {s.auth_type === 'token' ? (
                  <div className="space-y-1.5">
                    <Label htmlFor="ntfy-token">Access token</Label>
                    <Input id="ntfy-token" type="password" value={token} autoComplete="new-password"
                      placeholder={s.has_token ? '•••••••• (saved, leave blank to keep)' : ''}
                      onChange={e => setToken(e.target.value)} />
                    {s.has_token && (
                      <button type="button" className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
                        onClick={() => save({ clear_token: true })}>
                        Remove saved token
                      </button>
                    )}
                  </div>
                ) : (
                  <>
                    <div className="space-y-1.5">
                      <Label htmlFor="ntfy-username">Username</Label>
                      <Input id="ntfy-username" value={s.username} autoComplete="off"
                        onChange={e => set({ username: e.target.value })} />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="ntfy-password">Password</Label>
                      <Input id="ntfy-password" type="password" value={password} autoComplete="new-password"
                        placeholder={s.has_password ? '•••••••• (saved, leave blank to keep)' : ''}
                        onChange={e => setPassword(e.target.value)} />
                      {s.has_password && (
                        <button type="button" className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
                          onClick={() => save({ clear_password: true })}>
                          Remove saved password
                        </button>
                      )}
                    </div>
                  </>
                )}
                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor="ntfy-public">Public address of Bosun</Label>
                  <Input id="ntfy-public" type="url" value={s.public_url} placeholder="https://bosun.example.com"
                    onChange={e => set({ public_url: e.target.value })} />
                  <p className="text-xs text-muted-foreground">
                    Used for links and the Approve / Deny pages. Must be the normal address protected by Cloudflare Access.
                  </p>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="ntfy-decide-as">Approvals decided as</Label>
                  <select id="ntfy-decide-as" className="form-select" value={s.decide_as_user_id}
                    onChange={e => set({ decide_as_user_id: e.target.value })}>
                    <option value="">(choose a Full access user)</option>
                    {s.admins.map(a => <option key={a.id} value={a.id}>{a.username}{a.totp_enabled ? ' (2FA)' : ''}</option>)}
                  </select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="ntfy-require-totp">Two-factor before approving from the phone</Label>
                  <label className="flex items-center gap-2">
                    <input id="ntfy-require-totp" type="checkbox" checked={s.require_totp}
                      onChange={e => set({ require_totp: e.target.checked })} />
                    <span>Ask for my two-factor code</span>
                  </label>
                  {s.require_totp && s.decide_as_totp_missing && (
                    <p className="flex items-start gap-1.5 text-xs text-warning">
                      <ShieldAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                      The chosen user has no authenticator app. The code will not be asked for until they turn on two-factor sign-in.
                    </p>
                  )}
                </div>
              </fieldset>

              <div className="space-y-2 border-t pt-4">
                <p className="font-medium">Send these events</p>
                {EVENT_LABELS.map(ev => (
                  <div key={ev.key} className="flex items-start gap-2">
                    <input id={`ev-${ev.key}`} type="checkbox" className="mt-1" checked={s.events[ev.key]}
                      onChange={e => setEvent(ev.key, e.target.checked)} />
                    <label htmlFor={`ev-${ev.key}`} className="text-sm">
                      {ev.label}{ev.hint ? <span className="text-muted-foreground"> — {ev.hint}</span> : null}
                    </label>
                  </div>
                ))}
                {s.events.alerts && (
                  <div className="flex items-center gap-2 pl-6">
                    <Label htmlFor="ntfy-min-sev">Minimum severity</Label>
                    <select id="ntfy-min-sev" className="form-select w-auto"
                      value={s.events.min_severity}
                      onChange={e => setS(cur => (cur ? { ...cur, events: { ...cur.events, min_severity: e.target.value as Events['min_severity'] } } : cur))}>
                      <option value="warning">Warning</option>
                      <option value="critical">Critical</option>
                    </select>
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-3 border-t pt-4">
                <Button type="submit" size="lg" disabled={saving}>{saving ? 'Saving…' : 'Save phone notifications'}</Button>
                <Button type="button" variant="outline" size="lg" disabled={testing || !s.server_url} onClick={sendTest}>
                  <Send /> {testing ? 'Sending…' : 'Send test push'}
                </Button>
                <Button type="button" variant="outline" size="lg" disabled={revoking} onClick={revokeLinks}>
                  <Unlink /> {revoking ? 'Revoking…' : 'Revoke all phone links'}
                </Button>
              </div>
              {testError && (
                <div role="alert" className="break-words rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">
                  {testError}
                </div>
              )}
            </form>
          )}
        </CardContent>
      </Card>
    </>
  );
}
