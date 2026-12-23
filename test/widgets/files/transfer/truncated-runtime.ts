/**
 * The local File Manager runtime with a programmable truncated `list` reply and hash errors, for the adapter's
 * truncated-listing fallback. Everything else (tree, hash, upload, delete) runs the real scripts on the local disk.
 */
import * as local from './local-runtime';

const state = globalThis as unknown as {
  __bosunTruncatedListDir?: string;
  __bosunTruncatedListKeepItems?: boolean;
  __bosunHashErrors?: Record<string, string>;
};

export function setTruncatedListDir(dir: string | null, opts: { keepItems?: boolean } = {}): void {
  if (dir) {
    state.__bosunTruncatedListDir = dir;
    state.__bosunTruncatedListKeepItems = opts.keepItems === true;
  } else {
    delete state.__bosunTruncatedListDir;
    delete state.__bosunTruncatedListKeepItems;
  }
}

export function setHashError(path: string, message: string): void {
  state.__bosunHashErrors = { ...(state.__bosunHashErrors ?? {}), [path]: message };
}

export function clearTruncatedRuntime(): void {
  delete state.__bosunTruncatedListDir;
  delete state.__bosunTruncatedListKeepItems;
  delete state.__bosunHashErrors;
}

type LoadDataset = (serverId: string, loaded: unknown, id: string, args: Record<string, unknown>) => Promise<{ data: unknown; collectedAt: string }>;

export function executeMock(): Record<string, unknown> {
  const base = local.executeMock();
  const load = base.loadDataset as LoadDataset;
  return {
    ...base,
    loadDataset: async (serverId: string, loaded: unknown, id: string, args: Record<string, unknown>) => {
      const path = typeof args.path === 'string' ? args.path : '';
      if (id === 'list' && state.__bosunTruncatedListDir && path === state.__bosunTruncatedListDir) {
        if (state.__bosunTruncatedListKeepItems) {
          const real = await load(serverId, loaded, id, args);
          const data = (real.data ?? {}) as Record<string, unknown>;
          const items = Array.isArray(data.items)
            ? data.items.filter(item => !String((item as { name?: unknown }).name ?? '').includes('.bosun-same-storage-'))
            : [];
          return {
            data: { ...data, items, truncated: true, total: 7001 },
            collectedAt: new Date().toISOString(),
          };
        }
        return {
          data: {
            path, items: [], truncated: true, total: 7001,
            free: 8 * 1024 * 1024 * 1024, fs_total: 16 * 1024 * 1024 * 1024,
          },
          collectedAt: new Date().toISOString(),
        };
      }
      const hashError = state.__bosunHashErrors?.[path];
      if (id === 'hash' && hashError) return { data: { error: hashError }, collectedAt: new Date().toISOString() };
      return load(serverId, loaded, id, args);
    },
  };
}

export const streamMock = local.streamMock;
export const openLocalStreamSession = local.openLocalStreamSession;
