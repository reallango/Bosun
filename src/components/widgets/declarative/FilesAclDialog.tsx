'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, X } from 'lucide-react';
import type { AclEntry, AclResult } from '@/lib/widgets/runtime/files';
import type { PublicActionLike } from '@/lib/widgets/runtime/layout';
import { FilesPortal } from './FilesPortal';
import { buttonClass, iconButtonClass, inputClass } from './styles';

export const ACL_RIGHTS = ['FullControl', 'Modify', 'ReadAndExecute', 'Read', 'Write'] as const;
export const ACL_APPLIES = [
  'ThisFolderOnly', 'ThisFolderSubfoldersFiles', 'ThisFolderSubfolders', 'ThisFolderFiles',
  'SubfoldersFilesOnly', 'SubfoldersOnly', 'FilesOnly',
] as const;

const PROTECTED_SIDS = new Set(['S-1-5-18', 'S-1-5-32-544']);
const PROTECTED_NAMES = /^(?:NT AUTHORITY\\)?SYSTEM$|^(?:BUILTIN\\)?Administrators$/i;
const STALE = /permissions changed since you opened them/i;

export interface AclEditActions {
  add?: PublicActionLike;
  remove?: PublicActionLike;
  inheritance?: PublicActionLike;
  owner?: PublicActionLike;
}

export type AclLoad = () => Promise<{ ok: true; data: unknown } | { ok: false; error: string }>;
/** Runs one ACL action and returns its JSON answer. The caller supplies the endpoint call; tests supply a fake. */
export type AclRun = (action: PublicActionLike, params: Record<string, unknown>) => Promise<Record<string, unknown>>;

interface Props {
  itemName: string;
  path: string;
  isFolder: boolean;
  jail: string;
  actions: AclEditActions;
  loadAcl: AclLoad;
  runAction: AclRun;
  /** Extra advice for an error, when the admin service account could do the same change. */
  serviceHint?: (message: string) => string | null;
  onClose: () => void;
  onApplied?: (acl: AclResult) => void;
}

type Form = 'view' | 'add' | 'remove' | 'inheritance' | 'owner' | 'review';

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function rightOf(ace: AclEntry): string {
  return Array.isArray(ace.rights) ? String(ace.rights[0] ?? 'Special') : String(ace.rights ?? 'Special');
}

function appliesOf(ace: AclEntry): string {
  if (typeof ace.applies_to === 'string') return ace.applies_to;
  return Array.isArray(ace.appliesTo) ? ace.appliesTo.join(', ') : '';
}

function isProtected(ace: AclEntry): boolean {
  return PROTECTED_SIDS.has(String(ace.sid ?? '')) || PROTECTED_NAMES.test(ace.principal);
}

function removable(ace: AclEntry): boolean {
  return !ace.inherited && ace.type !== 'other' && !isProtected(ace)
    && (ACL_RIGHTS as readonly string[]).includes(rightOf(ace))
    && (ACL_APPLIES as readonly string[]).includes(appliesOf(ace));
}

function RuleList({ aces, onRemove }: { aces: AclEntry[]; onRemove?: (ace: AclEntry) => void }) {
  if (!aces.length) return <p className="mt-1 text-xs text-muted-foreground">No access rules.</p>;
  return (
    <ul aria-label="Access rules" className="mt-1 space-y-1">
      {aces.map((ace, i) => {
        const inherited = ace.inherited;
        const canRemove = removable(ace);
        const note = inherited ? 'inherited from parent'
          : isProtected(ace) ? 'SYSTEM and Administrators access is protected'
            : !canRemove ? 'this rule cannot be removed here' : undefined;
        return (
          <li key={`${ace.principal}-${ace.type}-${i}`} className={`rounded px-1.5 py-1 text-[11px] ${inherited ? 'bg-muted/30 text-muted-foreground' : 'bg-muted/50'}`}>
            <span className="font-medium">{ace.principal || '—'}</span>
            <span className={`ml-1 rounded px-1 ${ace.type === 'deny' ? 'bg-destructive/15 text-destructive' : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'}`}>{ace.type}</span>
            <span className="ml-1">{Array.isArray(ace.rights) ? ace.rights.join(', ') : rightOf(ace)}</span>
            <span className="ml-1 text-muted-foreground">mask {ace.mask}</span>
            {appliesOf(ace) && <span className="ml-1 text-muted-foreground">({appliesOf(ace)})</span>}
            {note && <span className="ml-1 text-muted-foreground">{note}</span>}
            {onRemove && (
              <button
                type="button" className="ml-2 underline disabled:no-underline disabled:opacity-50" disabled={!canRemove}
                title={note} onClick={() => onRemove(ace)}
              >Remove</button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The NTFS permissions editor of one file or folder. It reads the `acl` dataset, shows every rule (inherited ones
 * greyed), and sends every change to the package's acl_add / acl_remove / acl_inheritance / acl_owner action twice: once
 * with `preview` for the review step, then once to apply it with the etag the review started from. A stale etag shows
 * the reload message and a Reload button instead of applying.
 */
export function FilesAclDialog({ itemName, path, isFolder, jail, actions, loadAcl, runAction, serviceHint, onClose, onApplied }: Props) {
  const [acl, setAcl] = useState<AclResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [form, setForm] = useState<Form>('view');
  const [principal, setPrincipal] = useState('');
  const [ruleType, setRuleType] = useState<'allow' | 'deny'>('allow');
  const [rights, setRights] = useState<string>('Read');
  const [appliesTo, setAppliesTo] = useState<string>(isFolder ? 'ThisFolderSubfoldersFiles' : 'ThisFolderOnly');
  const [recursive, setRecursive] = useState(false);
  const [selected, setSelected] = useState<AclEntry | null>(null);
  const [inheritEnabled, setInheritEnabled] = useState(true);
  const [convert, setConvert] = useState<'copy' | 'remove'>('copy');
  const [owner, setOwner] = useState('');
  const [review, setReview] = useState<{ action: PublicActionLike; params: Record<string, unknown>; before: AclResult; after: AclResult; description: string } | null>(null);
  const loaded = useRef(false);

  const load = useCallback(async () => {
    setBusy(true); setError(null); setStale(false);
    try {
      const r = await loadAcl();
      if (!r.ok) throw new Error(r.error);
      const data = r.data as AclResult | null;
      if (!data || data.error) throw new Error(data?.error ?? 'The permissions could not be read.');
      setAcl(data);
      setInheritEnabled(data.inheritance !== false);
      setOwner(data.owner ?? '');
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }, [loadAcl]);

  useEffect(() => {
    if (loaded.current) return;
    loaded.current = true;
    void load();
  }, [load]);

  const call = useCallback(async (action: PublicActionLike, params: Record<string, unknown>) => {
    setBusy(true); setError(null); setNotice(null);
    try {
      return await runAction(action, params);
    } catch (e) {
      const message = messageOf(e);
      setError(message);
      if (STALE.test(message)) { setStale(true); setReview(null); setForm('view'); }
      throw e;
    } finally {
      setBusy(false);
    }
  }, [runAction]);

  const reviewChange = async (action: PublicActionLike | undefined, params: Record<string, unknown>, description: string) => {
    if (!action || !acl) return;
    try {
      const out = await call(action, { ...params, path, jail, expected: acl.etag ?? '', preview: true });
      const after = out as unknown as AclResult;
      setReview({ action, params, before: acl, after, description });
      setForm('review');
    } catch { /* the error is shown above the dialog */ }
  };

  const applyChange = async () => {
    if (!review) return;
    try {
      const out = await call(review.action, { ...review.params, path, jail, expected: review.before.etag ?? '', preview: false });
      const after = out as unknown as AclResult;
      setAcl(after);
      setReview(null);
      setForm('view');
      setNotice(String(out.message ?? 'The permissions were changed.'));
      onApplied?.(after);
      // Re-read the item so the dialog and the details panel carry the server's new etag and rule list.
      void load();
    } catch { /* the error is shown above the dialog */ }
  };

  const openRemove = (ace: AclEntry) => {
    setSelected(ace); setRecursive(false); setError(null); setNotice(null); setForm('remove');
  };
  const openInheritance = () => {
    setInheritEnabled(acl?.inheritance !== false); setConvert('copy'); setRecursive(false); setError(null); setForm('inheritance');
  };
  const openOwner = () => {
    setOwner(acl?.owner ?? ''); setRecursive(false); setError(null); setForm('owner');
  };

  const reviewAdd = () => {
    if (!principal.trim()) { setError('Enter a principal: DOMAIN\\name, name, BUILTIN\\Users or a SID.'); return; }
    void reviewChange(actions.add, {
      principal: principal.trim(), type: ruleType, rights, applies_to: appliesTo, recursive: isFolder && recursive,
    }, `Add ${ruleType} ${rights} for ${principal.trim()}`);
  };
  const reviewRemove = () => {
    if (!selected) return;
    void reviewChange(actions.remove, {
      principal: selected.principal, type: selected.type, rights: rightOf(selected), applies_to: appliesOf(selected),
      recursive: isFolder && recursive,
    }, `Remove ${selected.type} ${rightOf(selected)} for ${selected.principal}`);
  };
  const reviewInheritance = () => {
    void reviewChange(actions.inheritance, {
      enabled: inheritEnabled, convert, recursive: isFolder && recursive,
    }, inheritEnabled ? 'Turn inheritance on' : `Turn inheritance off and ${convert === 'copy' ? 'copy' : 'remove'} inherited rules`);
  };
  const reviewOwner = () => {
    if (!owner.trim()) { setError('Enter the new owner: DOMAIN\\name, name or a SID.'); return; }
    void reviewChange(actions.owner, { owner: owner.trim(), recursive: isFolder && recursive }, `Change the owner to ${owner.trim()}`);
  };

  const errorHint = error ? serviceHint?.(error) : null;
  const recursiveBox = isFolder && form !== 'view' && form !== 'review' && (
    <label className="mt-2 flex items-center gap-2 text-xs">
      <input type="checkbox" checked={recursive} onChange={e => setRecursive(e.target.checked)} />
      Apply to existing items inside
    </label>
  );

  return (
    <FilesPortal>
      <div role="dialog" aria-modal="true" aria-label={`Permissions: ${itemName}`} className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onClick={onClose}>
        <div className="max-h-[90vh] w-full max-w-2xl overflow-auto rounded-lg border border-border bg-card p-4 shadow-xl" onClick={e => e.stopPropagation()}>
          <div className="flex items-center gap-2">
            <h3 className="min-w-0 flex-1 truncate text-sm font-semibold">Permissions: {itemName}</h3>
            {busy && <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-label="Working" />}
            <button type="button" className={iconButtonClass} aria-label="Close permissions" onClick={onClose}><X className="size-4" aria-hidden /></button>
          </div>
          <p className="mt-1 break-all text-[11px] text-muted-foreground">{path}</p>

          {error && (
            <div role="alert" className="mt-2 rounded border border-destructive/30 bg-destructive/10 px-2 py-1 text-xs text-destructive">
              <span>{error}</span>
              {errorHint && <span className="ml-1">{errorHint}</span>}
              {stale && <button type="button" className="ml-2 underline" onClick={() => void load()}>Reload</button>}
            </div>
          )}
          {notice && <div role="status" className="mt-2 rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 text-xs">{notice}</div>}

          {!acl && busy && <p className="mt-3 text-xs text-muted-foreground">Reading permissions…</p>}
          {!acl && !busy && !error && <p className="mt-3 text-xs text-muted-foreground">The permissions could not be read.</p>}

          {acl && form === 'view' && (
            <>
              <div className="mt-2 space-y-0.5 text-xs">
                <p><span className="text-muted-foreground">Owner</span> {acl.owner || '—'} <span className="ml-2 text-muted-foreground">Group</span> {acl.group || '—'}</p>
                <p><span className="text-muted-foreground">Inheritance</span> {acl.inheritance ? 'enabled' : 'disabled'}{acl.protected ? ' (inheritance blocked)' : ''}</p>
                {acl.etag && <p className="text-[10px] text-muted-foreground">etag {acl.etag.slice(0, 16)}…</p>}
              </div>
              <RuleList aces={acl.aces ?? []} onRemove={actions.remove ? openRemove : undefined} />
              <div className="mt-3 flex flex-wrap justify-end gap-2">
                <button type="button" className={buttonClass} disabled={busy} onClick={() => void load()}>Reload</button>
                {actions.add && <button type="button" className={buttonClass} disabled={busy} onClick={() => { setError(null); setForm('add'); }}>Add rule</button>}
                {actions.inheritance && <button type="button" className={buttonClass} disabled={busy} onClick={openInheritance}>Inheritance…</button>}
                {actions.owner && <button type="button" className={buttonClass} disabled={busy} onClick={openOwner}>Change owner…</button>}
                <button type="button" className={buttonClass} onClick={onClose}>Close</button>
              </div>
            </>
          )}

          {acl && form === 'add' && (
            <div className="mt-3">
              <p className="text-xs font-medium">Add a rule</p>
              <label className="mt-2 block text-xs text-muted-foreground">Principal
                <input className={`${inputClass} mt-1 w-full`} aria-label="Principal" placeholder="DOMAIN\\name, name, BUILTIN\\Users or S-1-…" value={principal} onChange={e => setPrincipal(e.target.value)} />
              </label>
              <div className="mt-2 flex flex-wrap gap-2">
                <label className="text-xs text-muted-foreground">Type
                  <select className={`${inputClass} mt-1 block`} aria-label="Rule type" value={ruleType} onChange={e => setRuleType(e.target.value as 'allow' | 'deny')}>
                    <option value="allow">allow</option><option value="deny">deny</option>
                  </select>
                </label>
                <label className="text-xs text-muted-foreground">Rights
                  <select className={`${inputClass} mt-1 block`} aria-label="Rights" value={rights} onChange={e => setRights(e.target.value)}>
                    {ACL_RIGHTS.map(r => <option key={r} value={r}>{r}</option>)}
                  </select>
                </label>
                <label className="text-xs text-muted-foreground">Applies to
                  <select className={`${inputClass} mt-1 block`} aria-label="Applies to" value={appliesTo} onChange={e => setAppliesTo(e.target.value)}>
                    {(isFolder ? ACL_APPLIES : ['ThisFolderOnly']).map(a => <option key={a} value={a}>{a}</option>)}
                  </select>
                </label>
              </div>
              {recursiveBox}
              <div className="mt-3 flex justify-end gap-2">
                <button type="button" className={buttonClass} onClick={() => setForm('view')}>Cancel</button>
                <button type="button" className={buttonClass} disabled={busy} onClick={reviewAdd}>Review</button>
              </div>
            </div>
          )}

          {acl && form === 'remove' && selected && (
            <div className="mt-3">
              <p className="text-xs font-medium">Remove this rule</p>
              <p className="mt-1 text-xs text-muted-foreground">{selected.principal} · {selected.type} · {rightOf(selected)} · {appliesOf(selected)}</p>
              {selected.inherited && <p className="mt-1 text-xs text-destructive">This rule is inherited from the parent folder. Turn inheritance off first to change it.</p>}
              {recursiveBox}
              <div className="mt-3 flex justify-end gap-2">
                <button type="button" className={buttonClass} onClick={() => setForm('view')}>Cancel</button>
                <button type="button" className={buttonClass} disabled={busy || selected.inherited} onClick={reviewRemove}>Review</button>
              </div>
            </div>
          )}

          {acl && form === 'inheritance' && (
            <div className="mt-3">
              <p className="text-xs font-medium">Inheritance</p>
              <label className="mt-2 flex items-center gap-2 text-xs">
                <input type="checkbox" checked={inheritEnabled} onChange={e => setInheritEnabled(e.target.checked)} aria-label="Inheritance enabled" />
                Inherit permissions from the parent folder
              </label>
              {!inheritEnabled && (
                <label className="mt-2 block text-xs text-muted-foreground">Inherited rules
                  <select className={`${inputClass} mt-1 block`} aria-label="Inherited rules" value={convert} onChange={e => setConvert(e.target.value as 'copy' | 'remove')}>
                    <option value="copy">copy them into explicit rules</option>
                    <option value="remove">remove them</option>
                  </select>
                </label>
              )}
              {recursiveBox}
              <div className="mt-3 flex justify-end gap-2">
                <button type="button" className={buttonClass} onClick={() => setForm('view')}>Cancel</button>
                <button type="button" className={buttonClass} disabled={busy} onClick={reviewInheritance}>Review</button>
              </div>
            </div>
          )}

          {acl && form === 'owner' && (
            <div className="mt-3">
              <p className="text-xs font-medium">Change the owner</p>
              <label className="mt-2 block text-xs text-muted-foreground">Owner
                <input className={`${inputClass} mt-1 w-full`} aria-label="Owner" placeholder="DOMAIN\\name, name or S-1-…" value={owner} onChange={e => setOwner(e.target.value)} />
              </label>
              <p className="mt-1 text-[11px] text-muted-foreground">Changing the owner needs the service account.</p>
              {recursiveBox}
              <div className="mt-3 flex justify-end gap-2">
                <button type="button" className={buttonClass} onClick={() => setForm('view')}>Cancel</button>
                <button type="button" className={buttonClass} disabled={busy} onClick={reviewOwner}>Review</button>
              </div>
            </div>
          )}

          {acl && form === 'review' && review && (
            <div className="mt-3">
              <p className="text-xs font-medium">Review: {review.description}</p>
              <div className="mt-2 grid gap-2 md:grid-cols-2">
                <div>
                  <p className="text-[11px] font-medium text-muted-foreground">Before</p>
                  <RuleList aces={review.before.aces ?? []} />
                </div>
                <div>
                  <p className="text-[11px] font-medium text-muted-foreground">After</p>
                  <RuleList aces={review.after.aces ?? []} />
                </div>
              </div>
              {typeof review.after.items === 'number' && review.after.items > 1 && (
                <p className="mt-2 text-xs text-muted-foreground">This will apply to {review.after.items} items inside the folder.</p>
              )}
              {!!review.after.skipped?.length && <p className="mt-1 text-[11px] text-muted-foreground">{review.after.skipped.length} item{review.after.skipped.length === 1 ? '' : 's'} will be skipped (links and rules that do not match).</p>}
              {!!review.after.failed && <p className="mt-1 text-[11px] text-destructive">{review.after.failed} item{review.after.failed === 1 ? '' : 's'} could not be prepared.</p>}
              <div className="mt-3 flex justify-end gap-2">
                <button type="button" className={buttonClass} onClick={() => { setReview(null); setForm('view'); }}>Cancel</button>
                <button type="button" className={buttonClass} disabled={busy} onClick={() => void applyChange()}>Apply</button>
              </div>
            </div>
          )}
        </div>
      </div>
    </FilesPortal>
  );
}
