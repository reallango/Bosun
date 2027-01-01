'use client';

import { useRef, useState } from 'react';
import { Loader2, Upload, X } from 'lucide-react';
import type { Block } from '@/lib/widgets/runtime/spec-v2';
import { fillTemplate } from '@/lib/widgets/runtime/spec';
import { formatLimit, oversizeNotice } from '@/lib/widgets/runtime/files';
import type { ViewContext } from '@/lib/widgets/runtime/layout';
import type { LayoutUi } from './LayoutView';
import { startUpload, streamUrl } from './stream-xhr';
import { buttonClass, iconButtonClass } from './styles';

type UploadBlockSpec = Extract<Block, { type: 'upload' }>;

/** One file's state: sending, refused (with the server's own message), or done. */
interface Sending {
  file: File;
  loaded: number;
  status: 'sending' | 'error' | 'done';
  message: string;
  /** The server said the name is taken and the block may replace it. */
  replace: boolean;
}

/**
 * One file at a time into one of the widget's `upload` actions (level 36): a button and a drop area, progress, cancel,
 * and whatever the server says — on success and on failure. The name travels in the action's `name` parameter, so no
 * caller ever picks a path; `widget_id` says which widget instance the settings come from, and `confirm=1` is only sent
 * once the person has answered the action's own confirmation.
 *
 * A file the action's `overwrite` parameter can replace asks "Replace <name>?" on 409 CONFLICT and sends it again with
 * that parameter true. The block hides itself when the person may not run the action.
 */
export function UploadBlock({ block, ctx, ui }: { block: UploadBlockSpec; ctx: ViewContext; ui: LayoutUi }) {
  const action = ui.actions.get(block.action);
  const [chosen, setChosen] = useState<File | null>(null);
  const [asking, setAsking] = useState(false);
  const [sending, setSending] = useState<Sending | null>(null);
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [dragOver, setDragOver] = useState(false);
  const abort = useRef<{ abort(): void } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  if (!action || !ui.allowed(action)) return null;

  const limit = action.stream?.maxBytes;
  const label = block.label || 'Upload';
  const paramValue = (template: string): string => template.startsWith('literal:')
    ? template.slice(8)
    : fillTemplate(template, ctx);

  /** The query string of one attempt: the block's own parameters, the file's name, the choices and `overwrite`. */
  const query = (file: File, replace: boolean, confirm: boolean): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [name, template] of Object.entries(block.params ?? {})) out[name] = paramValue(template);
    for (const name of block.choices ?? []) out[name] = checked[name] === true;
    if (block.overwrite) out[block.overwrite] = replace;
    // The file's own name fills the action's `name` parameter, after everything else: a block never chooses it.
    out.name = file.name;
    if (confirm) out.confirm = '1';
    return out;
  };

  const send = (file: File, replace: boolean) => {
    if (limit && file.size > limit) {
      setSending({ file, loaded: 0, status: 'error', message: oversizeNotice([file], limit), replace: false });
      return;
    }
    setAsking(false);
    setChosen(null);
    const handle = startUpload(
      streamUrl(ui.serverId ?? '', ui.widgetType ?? '', action.id, query(file, replace, !!action.confirm), ui.widgetId),
      file,
      {
        onProgress: loaded => setSending(prev => prev && prev.file === file ? { ...prev, loaded, status: 'sending' } : { file, loaded, status: 'sending', message: '', replace: false }),
        onDone: message => {
          abort.current = null;
          setSending({ file, loaded: file.size, status: 'done', message: message || `Uploaded ${file.name}.`, replace: false });
          ui.refresh?.();
        },
        onError: failure => {
          abort.current = null;
          setSending({ file, loaded: 0, status: 'error', message: failure.message, replace: failure.conflict && !!block.overwrite });
        },
        onAbort: () => {
          abort.current = null;
          setSending(null);
        },
      },
    );
    abort.current = handle;
    setSending({ file, loaded: 0, status: 'sending', message: '', replace: false });
  };

  /** A file was picked or dropped: ask first when the action has a confirmation, otherwise send it. */
  const take = (file: File | null | undefined) => {
    if (!file) return;
    setSending(null);
    setChosen(file);
    if (action.confirm) setAsking(true);
    else send(file, false);
  };

  const confirmTitle = action.confirm ? fillTemplate(action.confirm.title, ctx) : '';
  const confirmText = action.confirm?.text ? fillTemplate(action.confirm.text, ctx) : '';

  return (
    <div className="space-y-1.5">
      <div
        onDragOver={e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragOver(true); } }}
        onDragLeave={() => setDragOver(false)}
        onDrop={e => { e.preventDefault(); setDragOver(false); take(e.dataTransfer.files?.[0]); }}
        className={`flex flex-wrap items-center gap-2 rounded-md border border-dashed px-2 py-1.5 text-xs ${dragOver ? 'border-primary bg-primary/5' : 'border-border'}`}
      >
        <button type="button" className={`${buttonClass} shrink-0`} onClick={() => input.current?.click()}
          title={action.description} disabled={sending?.status === 'sending'}>
          <Upload className="size-3.5" aria-hidden /> {label}
        </button>
        <span className="min-w-0 flex-1 truncate text-muted-foreground">
          {sending ? sending.file.name : `Drop one file here${block.accept ? ` (${block.accept})` : ''}`}
        </span>
        <input ref={input} type="file" className="sr-only" aria-label={label} accept={block.accept}
          onChange={e => { take(e.target.files?.[0]); e.target.value = ''; }} />
      </div>

      {(block.choices?.length ?? 0) > 0 && (
        <div className="flex flex-wrap gap-x-3 gap-y-1">
          {(block.choices ?? []).map(name => {
            const declared = action.params?.[name];
            return (
              <label key={name} className="flex items-center gap-1 text-xs text-muted-foreground">
                <input type="checkbox" className="size-3.5 accent-primary" checked={checked[name] === true}
                  onChange={e => setChecked(c => ({ ...c, [name]: e.target.checked }))} />
                {declared?.description || name}
              </label>
            );
          })}
        </div>
      )}

      {asking && chosen && (
        <div role="dialog" aria-label={confirmTitle || `Upload ${chosen.name}?`} className="space-y-1 rounded-md border border-border bg-muted/40 px-2 py-1.5 text-xs">
          <div className="font-medium">{confirmTitle || `Upload ${chosen.name}?`}</div>
          {confirmText && <div className="text-muted-foreground">{confirmText}</div>}
          <div className="flex flex-wrap gap-1.5">
            <button type="button" className={buttonClass} onClick={() => send(chosen, false)}>Upload {chosen.name}</button>
            <button type="button" className={buttonClass} onClick={() => { setAsking(false); setChosen(null); }}>Cancel</button>
          </div>
        </div>
      )}

      {sending && sending.status === 'sending' && (
        <div className="space-y-1 text-xs" role="status" aria-live="polite">
          <div className="flex items-center gap-2">
            <Loader2 className="size-3 animate-spin motion-reduce:animate-none" aria-hidden />
            <span className="min-w-0 flex-1 truncate">{sending.file.name}</span>
            <span className="tabular-nums">{sending.file.size ? Math.round((sending.loaded / sending.file.size) * 100) : 0}%</span>
            <button type="button" className={iconButtonClass} aria-label={`Cancel ${sending.file.name}`} onClick={() => abort.current?.abort()}>
              <X className="size-3" aria-hidden />
            </button>
          </div>
          <progress className="h-1 w-full accent-primary" max={sending.file.size || 1} value={sending.loaded} aria-label="Upload progress" />
        </div>
      )}

      {sending && sending.status === 'error' && (
        <div role="alert" className="space-y-1 rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1.5 text-xs text-destructive">
          <div className="break-words">{sending.message}</div>
          <div className="flex flex-wrap gap-1.5">
            {sending.replace && (
              <button type="button" className={buttonClass} onClick={() => send(sending.file, true)}>
                Replace {sending.file.name}
              </button>
            )}
            <button type="button" className={buttonClass} onClick={() => setSending(null)}>Dismiss</button>
          </div>
        </div>
      )}

      {sending && sending.status === 'done' && (
        <div role="status" className="flex flex-wrap items-start gap-2 rounded-md border border-border bg-muted/40 px-2 py-1.5 text-xs">
          <span className="min-w-0 flex-1 break-words">{sending.message}</span>
          <button type="button" className={iconButtonClass} aria-label="Dismiss" onClick={() => setSending(null)}>
            <X className="size-3" aria-hidden />
          </button>
        </div>
      )}

      {limit ? <div className="text-[11px] text-muted-foreground">One file at a time, up to {formatLimit(limit)}.</div> : null}
    </div>
  );
}
