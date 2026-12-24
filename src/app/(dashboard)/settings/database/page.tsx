/**
 * Database settings page: health and backup.
 *
 * Backed by /api/db/health and the export/import dialogs.
 */
'use client';

import { useCallback, useEffect, useState } from 'react';
import { PageHeader } from '@/components/settings/PageHeader';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { DatabaseExportDialog } from '@/components/dialogs/DatabaseExportDialog';
import { DatabaseImportDialog } from '@/components/dialogs/DatabaseImportDialog';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';

interface MigrationStatus {
  expected: string[];
  applied: string[];
  missing: string[];
  pending: string[];
  schemaVersion: string;
  upToDate: boolean;
}

interface DatabaseHealth {
  status: 'ok' | 'degraded' | 'error';
  ready: boolean;
  schemaVersion: string;
  nodeId: string | null;
  leader: string | null;
  raftIndex: number | null;
  migrations: MigrationStatus | null;
  tables: { expected: string[]; present: string[]; missing: string[] };
  counts: Record<string, number>;
  missingConfigKeys: string[];
  errors: string[];
  dbSizeBytes?: number | null;
  checkedAt?: string;
  checks?: { name: string; status: 'ok' | 'warn' | 'fail'; detail: string; durationMs: number }[];
}

const CHECK_DOT: Record<string, string> = { ok: 'bg-green-500', warn: 'bg-amber-500', fail: 'bg-red-500' };

const STATUS_STYLES: Record<string, string> = {
  ok: 'bg-green-100 text-green-700 dark:bg-green-900 dark:text-green-300',
  degraded: 'bg-amber-100 text-amber-700 dark:bg-amber-900 dark:text-amber-300',
  error: 'bg-red-100 text-red-700 dark:bg-red-900 dark:text-red-300',
};

export default function DatabaseSettingsPage() {
  const [health, setHealth] = useState<DatabaseHealth | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showExport, setShowExport] = useState(false);
  const [showImport, setShowImport] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const healthRes = await fetchWithAuth('/api/db/health');
      const healthJson = await healthRes.json();
      if (healthJson.error) throw new Error(healthJson.error.message);

      setHealth(healthJson.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load database status');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const status = health?.status ?? 'error';

  return (
    <>
      <PageHeader title="Database" description="Health, migrations and backups." />
      <div className="space-y-4 sm:space-y-6">
        {error && (
          <div className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">
            {error}
          </div>
        )}

        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-2">
            <CardTitle>Health</CardTitle>
            <span className={`px-3 py-1 text-sm rounded-full ${STATUS_STYLES[status]}`}>
              {status}
            </span>
          </CardHeader>
          <CardContent className="space-y-4">
            {loading || !health ? (
              <p className="text-sm text-muted-foreground">Loading…</p>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-4 text-sm sm:grid-cols-4">
                  <div>
                    <div className="text-muted-foreground">Ready</div>
                    <div>{health.ready ? 'Yes' : 'No'}</div>
                  </div>
                  <div>
                    <div className="text-muted-foreground">Schema version</div>
                    <div>{health.schemaVersion}</div>
                  </div>
                  <div>
                    <div className="text-muted-foreground">Node</div>
                    <div className="break-all font-mono text-xs">{health.nodeId || '—'}</div>
                  </div>
                  <div>
                    <div className="text-muted-foreground">Leader</div>
                    <div className="break-all font-mono text-xs">{health.leader || '—'}</div>
                  </div>
                </div>

                {health.checks && health.checks.length > 0 && (
                  <div>
                    <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2 text-sm">
                      <span className="font-medium">Checks</span>
                      <span className="text-xs text-muted-foreground">
                        {health.dbSizeBytes ? `${(health.dbSizeBytes / 1048576).toFixed(1)} MB · ` : ''}
                        {health.checkedAt ? new Date(health.checkedAt).toLocaleTimeString() : ''}
                      </span>
                    </div>
                    <ul className="divide-y rounded-md border text-sm">
                      {health.checks.map(c => (
                        <li key={c.name} className="flex items-start gap-2 px-3 py-2">
                          <span className={`mt-1.5 size-2 shrink-0 rounded-full ${CHECK_DOT[c.status]}`} aria-label={c.status} />
                          <span className="w-20 shrink-0 font-medium">{c.name}</span>
                          <span className="min-w-0 flex-1 break-words text-muted-foreground">{c.detail}</span>
                          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{c.durationMs} ms</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                <div>
                  <div className="text-sm font-medium mb-2">Migrations</div>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Migration</TableHead>
                        <TableHead>Status</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {(health.migrations?.expected || []).map(id => {
                        const applied = health.migrations?.applied.includes(id);
                        return (
                          <TableRow key={id}>
                            <TableCell className="font-mono text-xs">{id}</TableCell>
                            <TableCell>
                              <span className={applied ? 'text-success' : 'text-destructive'}>
                                {applied ? 'Applied' : 'Missing'}
                              </span>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                  {(health.migrations?.pending.length ?? 0) > 0 && (
                    <p className="mt-2 text-xs text-warning">
                      Unknown migrations applied: {health.migrations?.pending.join(', ')}
                    </p>
                  )}
                </div>

                {health.tables.missing.length > 0 && (
                  <p className="text-sm text-destructive">
                    Missing tables: {health.tables.missing.join(', ')}
                  </p>
                )}

                {health.missingConfigKeys.length > 0 && (
                  <p className="text-sm text-warning">
                    Missing config keys: {health.missingConfigKeys.join(', ')}
                  </p>
                )}

                <div>
                  <div className="text-sm font-medium mb-2">Row counts</div>
                  <div className="grid grid-cols-1 gap-x-6 gap-y-1 text-sm xs:grid-cols-2 sm:grid-cols-3">
                    {Object.entries(health.counts).map(([table, count]) => (
                      <div key={table} className="flex justify-between gap-2">
                        <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{table}</span>
                        <span>{count < 0 ? '—' : count}</span>
                      </div>
                    ))}
                  </div>
                </div>

                <Button variant="outline" size="sm" onClick={load}>
                  Refresh
                </Button>
              </>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Backup</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <p className="text-sm text-muted-foreground">
              Export the database to a portable backup, or restore from a previous backup file. A backup
              includes users, permission groups, secrets, and widget and OS packages with their
              configuration. Encrypted values (SSH keys, secret handles, password hashes, TOTP seeds) can
              only be used on a host with the same MASTER_KEY (encryption key).
            </p>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" onClick={() => setShowExport(true)}>Export</Button>
              <Button variant="outline" onClick={() => setShowImport(true)}>Import</Button>
            </div>
          </CardContent>
        </Card>
      </div>

      <DatabaseExportDialog open={showExport} onOpenChange={setShowExport} />
      <DatabaseImportDialog open={showImport} onOpenChange={setShowImport} onImported={load} />
    </>
  );
}
