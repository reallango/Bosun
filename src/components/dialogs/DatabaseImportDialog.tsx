/**
 * Modal for restoring a database backup.
 *
 * Uploads the selected file to /api/db/import, which auto-detects the format.
 * "Replace existing data" is a destructive, irreversible full restore and is
 * required for the sqlite/sql formats.
 */
'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { readJson } from '@/lib/api/readJson';

interface ImportResult {
  format: string;
  schemaVersion: string | null;
  counts: Record<string, number>;
  warnings: string[];
}

interface DatabaseImportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onImported?: () => void;
}

export function DatabaseImportDialog({ open, onOpenChange, onImported }: DatabaseImportDialogProps) {
  const [file, setFile] = useState<File | null>(null);
  const [replace, setReplace] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);

  const reset = () => {
    setFile(null);
    setReplace(false);
    setError(null);
    setResult(null);
  };

  const close = () => {
    reset();
    onOpenChange(false);
  };

  const handleImport = async () => {
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('replace', String(replace));

      const res = await fetchWithAuth('/api/db/import', { method: 'POST', body: formData });
      const json = await readJson<{ data?: unknown; error?: { message?: string } }>(res);
      if (json.error) throw new Error(json.error.message || `HTTP ${res.status}`);
      setResult(json.data as ImportResult);
      onImported?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Import failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={o => { if (!o) close(); }}>
      <DialogContent size="lg" className="overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Import Database</DialogTitle>
        </DialogHeader>

        {error && <div className="mb-4 text-sm text-destructive">{error}</div>}

        {result ? (
          <div className="space-y-3">
            <p className="text-sm">
              Imported <strong>{result.format}</strong> backup
              {result.schemaVersion ? ` (schema ${result.schemaVersion})` : ''}.
            </p>
            {Object.keys(result.counts).length > 0 && (
              <div className="text-sm">
                <p className="font-medium mb-1">Rows imported</p>
                <ul className="list-disc list-inside text-muted-foreground">
                  {Object.entries(result.counts).map(([table, count]) => (
                    <li key={table}>
                      <span className="font-mono text-xs">{table}</span>: {count}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {result.warnings.length > 0 && (
              <div className="text-sm text-warning">
                <p className="font-medium mb-1">Warnings</p>
                <ul className="list-disc list-inside">
                  {result.warnings.map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              </div>
            )}
            <div className="flex justify-end">
              <Button onClick={close}>Done</Button>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            <div>
              <Label className="mb-2">Backup file</Label>
              <Input
                type="file"
                accept=".json,.sqlite,.sqlite3,.sql,application/json,application/octet-stream,text/plain"
                onChange={e => setFile(e.target.files?.[0] ?? null)}
              />
              <p className="mt-1 text-xs text-muted-foreground">
                Format is detected automatically (JSON, SQLite snapshot, or SQL dump).
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                Encrypted values in a backup (SSH private keys, secret handles, password hashes, TOTP
                seeds) can only be used on a host with the same MASTER_KEY (encryption key) that made it.
              </p>
            </div>

            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                checked={replace}
                onChange={e => setReplace(e.target.checked)}
                className="mt-1"
              />
              <span>
                <span className="font-medium">Replace existing data</span>
                <span className="block text-muted-foreground">
                  Clears each table before importing. Required for SQLite/SQL restores.
                </span>
              </span>
            </label>

            {replace && (
              <p className="text-xs text-destructive">
                This permanently deletes existing rows in the imported tables and cannot be undone.
              </p>
            )}
          </div>
        )}

        {!result && (
          <div className="mt-2 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="outline" onClick={close} disabled={busy}>
              Cancel
            </Button>
            <Button
              variant={replace ? 'destructive' : 'default'}
              onClick={handleImport}
              disabled={busy || !file}
            >
              {busy ? 'Importing...' : replace ? 'Replace & Import' : 'Import'}
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
