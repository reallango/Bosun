'use client';

import { useEffect, useState } from 'react';
import { PageHeader } from '@/components/settings/PageHeader';
import { useAuth } from '@/hooks/useAuth';
import { roleLabel } from '@/lib/auth/levels';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import AppSettingsCard from '@/components/settings/AppSettingsCard';
import CollectionModeCard from '@/components/settings/CollectionModeCard';
import WakeOnLanCard from '@/components/settings/WakeOnLanCard';
import SmtpSettingsCard from '@/components/settings/SmtpSettingsCard';
import OidcSettingsCard from '@/components/settings/OidcSettingsCard';
import ProvisioningModeCard from '@/components/settings/ProvisioningModeCard';
import { readJson } from '@/lib/api/readJson';
import { channelName } from '@/lib/channels';

export default function SettingsPage() {
  const { user } = useAuth();
  const [build, setBuild] = useState<{ version: string; short: string; channel: string } | null>(null);

  useEffect(() => {
    let alive = true;
    fetch('/api/health', { cache: 'no-store' })
      .then(r => readJson<{ version?: { version?: string; short?: string; channel?: string } }>(r))
      .then(j => { if (alive && j.version) setBuild({ version: j.version.version ?? 'unknown', short: j.version.short ?? 'unknown', channel: j.version.channel ?? 'unknown' }); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  const fields = [
    { id: 'app-name', label: 'Application name', value: 'Bosun' },
    { id: 'current-user', label: 'Current user', value: user?.username || '' },
    { id: 'user-role', label: 'Access level', value: user?.role ? roleLabel(user.role) : '' },
  ];

  return (
    <>
      <PageHeader title="General" description="Application-wide settings and integrations." />
      <div className="space-y-4 sm:space-y-6">
        <Card>
          <CardHeader>
            <CardTitle>Overview</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              {fields.map(f => (
                <div key={f.id} className="space-y-1.5">
                  <Label htmlFor={f.id}>{f.label}</Label>
                  <Input id={f.id} value={f.value} readOnly className="bg-muted/50" />
                </div>
              ))}
            </div>
            <p className="mt-3 text-xs text-muted-foreground">
              Bosun {build?.version ?? 'unknown'} ({channelName(build?.channel)}, {build?.short ?? 'unknown'})
            </p>
          </CardContent>
        </Card>

        <AppSettingsCard />

        {user?.role === 'admin' && <CollectionModeCard />}

        <WakeOnLanCard />

        {user?.role === 'admin' && <ProvisioningModeCard />}

        {user?.role === 'admin' && <SmtpSettingsCard />}

        {user?.role === 'admin' && <OidcSettingsCard />}
      </div>
    </>
  );
}
