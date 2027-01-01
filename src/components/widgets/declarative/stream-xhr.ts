'use client';

/**
 * The browser side of a widget stream action (level 30): the URL of `/widget-streams/<type>/<action>`, one upload
 * through `XMLHttpRequest` (so the person sees progress and can cancel it), and one download saved as a file.
 *
 * Shared by the file browser (whose own upload must keep behaving exactly as before) and the generic upload block, so
 * there is one place that builds the query string, one place that reads the server's own message and one place that
 * decides what a failed upload says. `widget_id` is a scope for the server (which widget's settings fill `stream.args`,
 * and what the audit entry names), never a script argument.
 */
import { uploadFailureMessage } from '@/lib/widgets/runtime/files';

/** The stream URL of one action: its parameters in the query string, plus the widget instance the request came from. */
export function streamUrl(serverId: string, widgetType: string, actionId: string, params: Record<string, unknown>, widgetId?: string): string {
  const qs = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) qs.set(name, String(value));
  }
  if (widgetId) qs.set('widget_id', widgetId);
  return `/api/servers/${encodeURIComponent(serverId)}/widget-streams/${encodeURIComponent(widgetType)}/${encodeURIComponent(actionId)}?${qs.toString()}`;
}

/** The `message` of a successful upload answer (`{ data: { message } }`, or a bare `{ message }`), when it has one. */
export function streamSuccessMessage(text: string): string | null {
  try {
    const body = JSON.parse(text) as { message?: unknown; data?: { message?: unknown } };
    const message = typeof body.data?.message === 'string' ? body.data.message : body.message;
    return typeof message === 'string' && message ? message : null;
  } catch {
    return null;
  }
}

export interface UploadHandlers {
  onProgress?: (loaded: number, total: number) => void;
  /** The server accepted the upload; `message` is what it said about it. */
  onDone: (message: string | null) => void;
  /** The server refused it: `status`, its own message, and whether that message means "the name is taken". */
  onError: (failure: { status: number; message: string; conflict: boolean }) => void;
  onAbort?: () => void;
  /** A message that came back with an error is turned into what the person reads (a service-account hint, for one). */
  decorate?: (message: string) => string;
}

export interface UploadHandle { abort(): void }

/**
 * Send one file as the raw body of a PUT. The body is the file itself, so the server can stream it straight to the host
 * and refuses an oversized one before it is sent (the caller checks the action's limit first).
 */
export function startUpload(url: string, file: Blob, handlers: UploadHandlers, maxBytes?: number): UploadHandle {
  const xhr = new XMLHttpRequest();
  xhr.open('PUT', url);
  xhr.setRequestHeader('Content-Type', 'application/octet-stream');
  xhr.upload.onprogress = e => {
    if (e.lengthComputable) handlers.onProgress?.(e.loaded, e.total);
  };
  xhr.onload = () => {
    if (xhr.status >= 200 && xhr.status < 300) {
      handlers.onDone(streamSuccessMessage(xhr.responseText));
      return;
    }
    const raw = uploadFailureMessage(xhr.status, xhr.responseText, maxBytes);
    const message = handlers.decorate ? handlers.decorate(raw) : raw;
    // The route answers 409 CONFLICT for the action's own `conflictExitCode`; an "already exists" message means the
    // same thing when a package reports it with another code.
    handlers.onError({ status: xhr.status, message, conflict: xhr.status === 409 || /exist/i.test(raw) });
  };
  xhr.onerror = () => handlers.onError({ status: 0, message: 'The upload failed', conflict: false });
  xhr.onabort = () => handlers.onAbort?.();
  xhr.send(file);
  return { abort: () => { try { xhr.abort(); } catch { /* already finished */ } } };
}

/** The name a download answer gives the file: its `Content-Disposition`, or the fallback. */
export function downloadName(res: Response, fallback: string): string {
  const header = res.headers.get('Content-Disposition') ?? '';
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (encoded) { try { return decodeURIComponent(encoded[1]); } catch { /* use the fallback */ } }
  const plain = /filename="([^"]*)"/i.exec(header);
  return plain?.[1] || fallback;
}

/** The message of a failed stream answer (`{ error: { message } }`), or `HTTP <status>`. */
export async function streamErrorMessage(res: Response): Promise<string> {
  let message = `HTTP ${res.status}`;
  try {
    const body = await res.json() as { error?: string | { message?: string } };
    message = typeof body.error === 'string' ? body.error : body.error?.message || message;
  } catch { /* not JSON */ }
  return message;
}

/**
 * Fetch a stream and save it as a file through a temporary object URL. A refusal is thrown with the server's own
 * message, so the caller can show it where the person is looking.
 */
export async function saveStream(url: string, fallback: string, fetchImpl: (url: string, init?: RequestInit) => Promise<Response>): Promise<string> {
  const res = await fetchImpl(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(await streamErrorMessage(res));
  const objectUrl = URL.createObjectURL(await res.blob());
  const name = downloadName(res, fallback);
  const a = document.createElement('a');
  a.href = objectUrl;
  a.download = name;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
  return name;
}
