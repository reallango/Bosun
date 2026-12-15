'use client';

import { useEffect, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import { allowsResourceLimit, RESOURCE_NAME_RE, send, type Grant, type GrantResource, type PermissionData, type PermissionDef, type PermissionGroup } from './data';

/** What the editor holds for one permission. */
interface Row {
  on: boolean;
  /** Deny wins over every allow: it takes the permission away, even if the access level includes it. */
  effect: 'allow' | 'deny';
  mode: 'all' | 'selected';
  servers: string[];
  groups: string[];
  /** Only these stacks/containers (empty: the whole server). */
  resources: GrantResource[];
  /** datetime-local value, or '' for never. */
  expires: string;
}

const EMPTY: Row = { on: false, effect: 'allow', mode: 'all', servers: [], groups: [], resources: [], expires: '' };

/** An ISO time as a datetime-local value (local time, minutes). */
function toLocalInput(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

const RISK_STYLE: Record<PermissionDef['risk'], string> = {
  low: 'bg-muted text-muted-foreground',
  medium: 'bg-amber-500/15 text-amber-800 dark:text-amber-300',
  high: 'bg-destructive/15 text-destructive',
};

/** Rows from a group's saved grants. */
function rowsFromGrants(grants: Grant[]): Record<string, Row> {
  const rows: Record<string, Row> = {};
  for (const g of grants) {
    // A row starts as "only some" and becomes "all" when an all-servers grant is seen. (Starting from the
    // empty row's "all" would show a server-scoped grant as all servers, and saving would then widen it.)
    const r = rows[g.permission] ?? { ...EMPTY, on: true, mode: 'selected' as const, effect: g.effect === 'deny' ? 'deny' as const : 'allow' as const, servers: [], groups: [], resources: [], expires: '' };
    if (g.scope.type === 'all') r.mode = 'all';
    else if (g.scope.type === 'server') { if (!r.servers.includes(g.scope.id)) r.servers.push(g.scope.id); }
    else if (!r.groups.includes(g.scope.id)) r.groups.push(g.scope.id);
    if (g.resource && !r.resources.some(x => x.kind === g.resource!.kind && x.name === g.resource!.name)) r.resources.push(g.resource);
    if (g.expiresAt && !r.expires) r.expires = toLocalInput(g.expiresAt);
    rows[g.permission] = r;
  }
  // A permission granted for everything stays "all" even if narrower grants were also saved.
  for (const g of grants) if (g.scope.type === 'all') rows[g.permission].mode = 'all';
  return rows;
}

/** Grants from the editor's rows, or an error message naming the permission that is incomplete. */
function grantsFromRows(rows: Record<string, Row>, catalog: PermissionDef[]): { grants: Grant[] } | { error: string } {
  const grants: Grant[] = [];
  for (const def of catalog) {
    const r = rows[def.id];
    if (!r?.on) continue;
    let expiresAt: string | undefined;
    if (r.expires) {
      const at = new Date(r.expires);
      if (Number.isNaN(at.getTime()) || at.getTime() <= Date.now()) return { error: `The expiry of "${def.label}" must be in the future.` };
      expiresAt = at.toISOString();
    }
    const extra = { ...(r.effect === 'deny' ? { effect: 'deny' as const } : {}), ...(expiresAt ? { expiresAt } : {}) };
    // Each chosen server (or all servers) times each chosen stack/container (or the whole server).
    const limits: Array<GrantResource | undefined> = allowsResourceLimit(def) && r.resources.length ? r.resources : [undefined];
    const scopes: Grant['scope'][] = def.scope === 'global' || r.mode === 'all'
      ? [{ type: 'all' }]
      : [...r.servers.map(id => ({ type: 'server' as const, id })), ...r.groups.map(id => ({ type: 'server_group' as const, id }))];
    if (!scopes.length) return { error: `Choose at least one server or server group for "${def.label}", or switch it to all servers.` };
    for (const scope of scopes) for (const resource of limits) grants.push({ permission: def.id, scope, ...extra, ...(resource ? { resource } : {}) });
  }
  return { grants };
}

export function GroupEditorDialog({
  open, group, data, onOpenChange, onSaved,
}: { open: boolean; group: PermissionGroup | null; data: PermissionData; onOpenChange: (o: boolean) => void; onSaved: () => void }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [rows, setRows] = useState<Record<string, Row>>({});
  const [openScope, setOpenScope] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setName(group?.name ?? '');
    setDescription(group?.description ?? '');
    setRows(rowsFromGrants(group?.grants ?? []));
    setOpenScope(null);
    setError(null);
  }, [open, group]);

  // Catalog entries in order, under their headings.
  const sections = useMemo(() => {
    const out: Array<{ heading: string; items: PermissionDef[] }> = [];
    for (const def of data.catalog) {
      const existing = out.find(s => s.heading === def.group);
      if (existing) existing.items.push(def); else out.push({ heading: def.group, items: [def] });
    }
    return out;
  }, [data.catalog]);

  const labelOf = (id: string) => data.catalog.find(p => p.id === id)?.label ?? id;
  const patch = (id: string, change: Partial<Row>) => setRows(prev => ({ ...prev, [id]: { ...(prev[id] ?? EMPTY), ...change } }));
  const toggleIn = (list: string[], id: string) => (list.includes(id) ? list.filter(x => x !== id) : [...list, id]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const built = grantsFromRows(rows, data.catalog);
    if ('error' in built) { setError(built.error); return; }
    setSaving(true);
    try {
      const body = { name: name.trim(), description: description.trim() || null, grants: built.grants };
      if (group) await send(`/api/permission-groups/${group.id}`, 'PATCH', body);
      else await send('/api/permission-groups', 'POST', body);
      onSaved();
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const enabledCount = Object.values(rows).filter(r => r.on).length;

  return (
    <Dialog open={open} onOpenChange={o => { if (!saving) onOpenChange(o); }}>
      <DialogContent size="xl">
        <DialogHeader>
          <DialogTitle>{group ? `Edit ${group.name}` : 'New permission group'}</DialogTitle>
          <DialogDescription>
            A group adds permissions on top of a user&apos;s or API key&apos;s access level. Each one can apply to all servers or only some.
          </DialogDescription>
        </DialogHeader>
        <form id="group-form" onSubmit={submit} className="contents">
          <DialogBody className="space-y-5">
            {error && <div role="alert" className="rounded-md bg-destructive/10 p-2 text-sm text-destructive">{error}</div>}
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="g-name">Name</Label>
                <Input id="g-name" value={name} onChange={e => setName(e.target.value)} maxLength={60} required placeholder="e.g. Restart only" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="g-desc">Description</Label>
                <Input id="g-desc" value={description} onChange={e => setDescription(e.target.value)} maxLength={300} placeholder="Optional" />
              </div>
            </div>

            {sections.map(section => (
              <fieldset key={section.heading} className="space-y-1">
                <legend className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{section.heading}</legend>
                {section.items.map(def => {
                  const r = rows[def.id] ?? EMPTY;
                  const scoped = def.scope === 'server' && r.on && r.mode === 'selected';
                  const chosen = r.servers.length + r.groups.length;
                  return (
                    <div key={def.id} className={cn('rounded-md border px-3 py-2', r.on ? (r.effect === 'deny' ? 'border-destructive/50 bg-destructive/5' : 'border-primary/40 bg-primary/5') : 'border-transparent hover:bg-muted/40')}>
                      <div className="flex items-start gap-2">
                        <input id={`p-${def.id}`} type="checkbox" className="mt-1" checked={r.on} onChange={e => patch(def.id, { on: e.target.checked })} />
                        <div className="min-w-0 flex-1">
                          <label htmlFor={`p-${def.id}`} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm font-medium">
                            {def.label}
                            <span className={cn('rounded px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide', RISK_STYLE[def.risk])}>{def.risk} risk</span>
                          </label>
                          <p className="text-xs text-muted-foreground">{def.description}</p>
                          <p className="text-[11px] text-muted-foreground">
                            {def.defaultLevel === 'viewer' ? 'Everyone has this by default; deny it to take it away.'
                              : def.defaultLevel === 'operator' ? 'Already included in Read + actions.'
                              : def.defaultLevel === 'explicit' ? 'No access level holds this, not even Full access: grant it here or through an access request.'
                              : 'Only included in Full access.'}
                            {(def.implies?.length ?? 0) > 0 && ` Also allows: ${def.implies!.map(labelOf).join(', ')}.`}
                          </p>
                        </div>
                        {r.on && (
                          <select
                            aria-label={`Allow or deny ${def.label}`}
                            className={cn('form-select !h-8 !w-auto shrink-0 text-xs', r.effect === 'deny' && 'border-destructive text-destructive')}
                            value={r.effect}
                            onChange={e => patch(def.id, { effect: e.target.value as Row['effect'] })}
                          >
                            <option value="allow">Allow</option>
                            <option value="deny">Deny</option>
                          </select>
                        )}
                        {r.on && def.scope === 'server' && (
                          <select
                            aria-label={`Where ${def.label} applies`}
                            className="form-select !h-8 !w-auto shrink-0 text-xs"
                            value={r.mode}
                            onChange={e => { patch(def.id, { mode: e.target.value as Row['mode'] }); if (e.target.value === 'selected') setOpenScope(def.id); }}
                          >
                            <option value="all">All servers</option>
                            <option value="selected">Only some…</option>
                          </select>
                        )}
                      </div>

                      {r.on && allowsResourceLimit(def) && (
                        <ResourceLimits row={r} label={def.label} onChange={resources => patch(def.id, { resources })} />
                      )}
                      {r.on && (
                        <div className="mt-2 flex flex-wrap items-center gap-2 pl-6 text-xs">
                          <label htmlFor={`exp-${def.id}`} className="text-muted-foreground">Expires</label>
                          <input id={`exp-${def.id}`} type="datetime-local" className="form-input !h-7 !w-auto text-xs" value={r.expires} onChange={e => patch(def.id, { expires: e.target.value })} />
                          {r.expires ? <button type="button" className="text-primary hover:underline" onClick={() => patch(def.id, { expires: '' })}>Never</button> : <span className="text-muted-foreground">Never</span>}
                        </div>
                      )}

                      {scoped && (
                        <div className="mt-2 pl-6">
                          <button type="button" className="text-xs text-primary hover:underline" onClick={() => setOpenScope(openScope === def.id ? null : def.id)}>
                            {chosen === 0 ? 'Choose servers…' : `${r.groups.length} group${r.groups.length === 1 ? '' : 's'}, ${r.servers.length} server${r.servers.length === 1 ? '' : 's'} chosen`}
                            {openScope === def.id ? ' (hide)' : ' (edit)'}
                          </button>
                          {openScope === def.id && (
                            <div className="mt-1.5 grid gap-3 rounded-md border p-2 sm:grid-cols-2">
                              <div>
                                <div className="mb-1 text-[11px] font-medium uppercase text-muted-foreground">Server groups</div>
                                {data.serverGroups.length === 0 && <p className="text-xs text-muted-foreground">None yet (optional).</p>}
                                {data.serverGroups.map(sg => (
                                  <label key={sg.id} className="flex items-center gap-2 py-0.5 text-sm">
                                    <input type="checkbox" checked={r.groups.includes(sg.id)} onChange={() => patch(def.id, { groups: toggleIn(r.groups, sg.id) })} />
                                    <span className="truncate">{sg.name}</span>
                                    <span className="text-xs text-muted-foreground">{sg.server_ids.length}</span>
                                  </label>
                                ))}
                              </div>
                              <div>
                                <div className="mb-1 text-[11px] font-medium uppercase text-muted-foreground">Servers</div>
                                {data.servers.length === 0 && <p className="text-xs text-muted-foreground">No servers yet.</p>}
                                <div className="max-h-32 overflow-y-auto">
                                  {data.servers.map(s => (
                                    <label key={s.id} className="flex items-center gap-2 py-0.5 text-sm">
                                      <input type="checkbox" checked={r.servers.includes(s.id)} onChange={() => patch(def.id, { servers: toggleIn(r.servers, s.id) })} />
                                      <span className="truncate">{s.name}</span>
                                    </label>
                                  ))}
                                </div>
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </fieldset>
            ))}
          </DialogBody>
          <DialogFooter>
            <span className="mr-auto self-center text-xs text-muted-foreground">{enabledCount} permission{enabledCount === 1 ? '' : 's'} selected</span>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>Cancel</Button>
            <Button type="submit" disabled={saving}>{saving ? 'Saving…' : group ? 'Save' : 'Create group'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** "Only these stacks/containers": chips plus a small form to add one (a name, or a prefix ending in *). */
function ResourceLimits({ row, label, onChange }: { row: Row; label: string; onChange: (r: GrantResource[]) => void }) {
  const [kind, setKind] = useState<GrantResource['kind']>('stack');
  const [name, setName] = useState('');
  const [bad, setBad] = useState(false);
  const add = () => {
    const n = name.trim();
    if (!RESOURCE_NAME_RE.test(n)) { setBad(true); return; }
    if (!row.resources.some(r => r.kind === kind && r.name === n)) onChange([...row.resources, { kind, name: n }]);
    setName(''); setBad(false);
  };
  return (
    <div className="mt-2 space-y-1 pl-6 text-xs">
      <div className="text-muted-foreground">
        {row.resources.length === 0 ? 'Whole server (every stack and container).' : 'Only these (a stack also covers its containers):'}
      </div>
      {row.resources.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {row.resources.map(r => (
            <span key={`${r.kind}:${r.name}`} className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5">
              <span className="text-muted-foreground">{r.kind}</span> <span className="font-mono">{r.name}</span>
              <button type="button" aria-label={`Remove ${r.kind} ${r.name}`} className="text-muted-foreground hover:text-destructive"
                onClick={() => onChange(row.resources.filter(x => !(x.kind === r.kind && x.name === r.name)))}>×</button>
            </span>
          ))}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-1">
        <select aria-label={`Limit ${label} to a`} className="form-select !h-7 !w-auto text-xs" value={kind} onChange={e => setKind(e.target.value as GrantResource['kind'])}>
          <option value="stack">Stack</option>
          <option value="container">Container</option>
        </select>
        <input aria-label={`${kind} name for ${label}`} className={cn('form-input !h-7 !w-40 text-xs', bad && 'border-destructive')} value={name}
          placeholder="name, or prefix*" onChange={e => { setName(e.target.value); setBad(false); }}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); add(); } }} />
        <button type="button" className="rounded border px-2 py-0.5 hover:bg-accent" onClick={add}>Limit to it</button>
        {bad && <span className="text-destructive">Letters, digits, _ . - (a trailing * matches by prefix)</span>}
      </div>
    </div>
  );
}