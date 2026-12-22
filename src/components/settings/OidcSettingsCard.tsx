'use client';

import { useCallback, useEffect, useState } from 'react';
import { KeyRound, ShieldCheck } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useToast } from '@/components/ui/toast';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { readJson } from '@/lib/api/readJson';

export interface OidcSettingsView {
  enabled: boolean;
  display_name: string;
  issuer: string;
  client_id: string;
  client_secret_set: boolean;
  scopes: string;
  public_base_url: string;
  public_base_url_effective: string | null;
  redirect_uri: string | null;
  hint_header: string;
  only: boolean;
  test_ok_at: string | null;
  test_ok_email: string | null;
  test_ok_sub: string | null;
  test_matches_current: boolean;
  local_admin_ok: boolean;
  oidc_disable_env: boolean;
}

type ApiResult<T> = { data?: T; error?: { message?: string } };

/** The form itself (pure props, so it renders in tests without a fetch). */
export function OidcSettingsFields({
  s, set, secret, setSecret, saving, onSave,
}: {
  s: OidcSettingsView;
  set: (patch: Partial<OidcSettingsView>) => void;
  secret: string;
  setSecret: (value: string) => void;
  saving: boolean;
  onSave: (extra?: Record<string, unknown>) => void;
}) {
  return (
    <form className="space-y-4" onSubmit={e => { e.preventDefault(); onSave(); }}>
      <p className="text-muted-foreground">
        Sign in with your company identity provider (for example Cloudflare Access). Roles and permissions stay as set
        in Bosun; the provider only says who signed in. Save, run a test sign-in, then enable.
      </p>
      {s.oidc_disable_env && (
        <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">
          OIDC_DISABLE=1 is set in this server&apos;s environment: single sign-on is forced off and the routes answer
          404. Remove it and restart to use these settings.
        </div>
      )}
      <fieldset disabled={saving} className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="oidc-enabled">Single sign-on</Label>
          <select id="oidc-enabled" className="form-select" value={s.enabled ? 'true' : 'false'}
            onChange={e => set({ enabled: e.target.value === 'true' })}>
            <option value="false">Disabled</option>
            <option value="true">Enabled</option>
          </select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="oidc-only">OIDC-only mode</Label>
          <select id="oidc-only" className="form-select" value={s.only ? 'true' : 'false'}
            onChange={e => set({ only: e.target.value === 'true' })}>
            <option value="false">Off (show the login page)</option>
            <option value="true">On (forward everyone to the provider)</option>
          </select>
          <p className="text-xs text-muted-foreground">
            {s.test_matches_current ? 'Test sign-in recorded for this issuer and client id.' : 'Requires a successful test sign-in.'}
            {' '}
            {s.local_admin_ok ? 'A local admin with a password exists.' : 'Needs an enabled local admin with a password.'}
          </p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="oidc-display-name">Button text</Label>
          <Input id="oidc-display-name" value={s.display_name} placeholder="Single sign-on"
            onChange={e => set({ display_name: e.target.value })} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="oidc-issuer">Issuer URL</Label>
          <Input id="oidc-issuer" value={s.issuer} placeholder="https://team.cloudflareaccess.com"
            onChange={e => set({ issuer: e.target.value })} />
          <p className="text-xs text-muted-foreground">Must be https. Bosun reads the endpoints from its discovery document.</p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="oidc-client-id">Client id</Label>
          <Input id="oidc-client-id" value={s.client_id} autoComplete="off"
            onChange={e => set({ client_id: e.target.value })} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="oidc-client-secret">Client secret</Label>
          <Input id="oidc-client-secret" type="password" value={secret} autoComplete="new-password"
            placeholder={s.client_secret_set ? '•••••••• (saved, leave blank to keep)' : ''}
            onChange={e => setSecret(e.target.value)} />
          {s.client_secret_set && (
            <button type="button" className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
              onClick={() => onSave({ clear_client_secret: true })}>
              Remove saved secret
            </button>
          )}
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="oidc-scopes">Scopes</Label>
          <Input id="oidc-scopes" value={s.scopes} placeholder="openid email profile"
            onChange={e => set({ scopes: e.target.value })} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="oidc-public-base">Public base URL</Label>
          <Input id="oidc-public-base" type="url" value={s.public_base_url}
            placeholder={s.public_base_url_effective || 'https://bosun.example.com'}
            onChange={e => set({ public_base_url: e.target.value })} />
          <p className="text-xs text-muted-foreground">Used for the redirect URI, never the address a request came in on.</p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="oidc-hint-header">Hint header</Label>
          <Input id="oidc-hint-header" value={s.hint_header} placeholder="Cf-Access-Jwt-Assertion"
            onChange={e => set({ hint_header: e.target.value })} />
          <p className="text-xs text-muted-foreground">
            When this header is present, the login page forwards to the provider. Its value is never trusted. Empty = no hint.
          </p>
        </div>
        <div className="space-y-1.5 sm:col-span-2">
          <Label htmlFor="oidc-redirect-uri">Redirect URI (copy this into the provider)</Label>
          <Input id="oidc-redirect-uri" readOnly value={s.redirect_uri || '(set the public base URL first)'}
            className="bg-muted/50 font-mono text-xs" />
        </div>
      </fieldset>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" size="lg" disabled={saving}>{saving ? 'Saving…' : 'Save single sign-on settings'}</Button>
      </div>
    </form>
  );
}

/** The test-sign-in button and the recorded result (pure props). */
export function OidcTestStatus({ s, onTest }: { s: OidcSettingsView; onTest: () => void }) {
  return (
    <div className="space-y-2 border-t pt-4">
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" variant="outline" size="lg" onClick={onTest}>
          <KeyRound /> Test sign-in
        </Button>
        <span className="text-xs text-muted-foreground">
          Opens the provider in a new tab. Its callback never signs this browser in; it records that the provider works.
          Reload this page after the test to see the result.
        </span>
      </div>
      {s.test_ok_at ? (
        <p className="text-xs text-muted-foreground">
          Last successful test: {new Date(s.test_ok_at).toLocaleString()}
          {s.test_ok_email ? ` as ${s.test_ok_email}` : ''}
          {s.test_ok_sub ? ` (${s.test_ok_sub})` : ''}
          {s.test_matches_current ? '' : ' — it was for a different issuer or client id, run it again.'}
        </p>
      ) : (
        <p className="text-xs text-muted-foreground">No successful test sign-in recorded yet.</p>
      )}
    </div>
  );
}

export default function OidcSettingsCard() {
  const { toast } = useToast();
  const [s, setS] = useState<OidcSettingsView | null>(null);
  const [secret, setSecret] = useState('');
  const [saving, setSaving] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const j = await readJson<ApiResult<OidcSettingsView>>(await fetchWithAuth('/api/settings/oidc'));
      if (!j.data) throw new Error(j.error?.message || 'Failed to load');
      setS(j.data);
    } catch (err) {
      toast('Failed to load single sign-on settings', { variant: 'error', description: err instanceof Error ? err.message : undefined });
    }
  }, [toast]);

  useEffect(() => { load(); }, [load]);

  const set = (patch: Partial<OidcSettingsView>) => setS(cur => (cur ? { ...cur, ...patch } : cur));

  const save = async (extra: Record<string, unknown> = {}) => {
    if (!s) return;
    setSaving(true);
    setTestError(null);
    try {
      const body: Record<string, unknown> = {
        enabled: s.enabled, display_name: s.display_name, issuer: s.issuer, client_id: s.client_id,
        scopes: s.scopes, public_base_url: s.public_base_url, hint_header: s.hint_header, only: s.only, ...extra,
      };
      if (secret) body.client_secret = secret;
      const res = await fetchWithAuth('/api/settings/oidc', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const j = await readJson<ApiResult<OidcSettingsView>>(res);
      if (!res.ok || !j.data) throw new Error(j.error?.message || `HTTP ${res.status}`);
      setS(j.data);
      setSecret('');
      toast('Single sign-on settings saved', { variant: 'success' });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Saving failed';
      setTestError(message);
      toast('Could not save single sign-on settings', { variant: 'error', description: message });
    } finally {
      setSaving(false);
    }
  };

  const testSignIn = () => {
    setTestError(null);
    window.open('/api/auth/oidc/start?test=1', '_blank', 'noopener');
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><ShieldCheck className="size-4" aria-hidden /> Single sign-on (OIDC)</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {!s ? (
          <p className="text-muted-foreground">Loading…</p>
        ) : (
          <>
            <OidcSettingsFields s={s} set={set} secret={secret} setSecret={setSecret} saving={saving} onSave={save} />
            {testError && (
              <div role="alert" className="break-words rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">
                {testError}
              </div>
            )}
            <OidcTestStatus s={s} onTest={testSignIn} />
          </>
        )}
      </CardContent>
    </Card>
  );
}
