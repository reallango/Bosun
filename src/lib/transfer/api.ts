/** Request validation shared by the transfer routes. Only small JSON documents cross the network here. */
import type { DeleteSourceAccount, TransferConflict, TransferMode, TransferRequest } from './types';

export class TransferApiError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = 'INVALID_TRANSFER') {
    super(message);
    this.name = 'TransferApiError';
    this.status = status;
    this.code = code;
  }
}

function object(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TransferApiError(`${what} must be an object`);
  return value as Record<string, unknown>;
}

function text(value: unknown, what: string, max = 4096): string {
  if (typeof value !== 'string' || !value.trim()) throw new TransferApiError(`${what} is required`);
  if (value.length > max) throw new TransferApiError(`${what} is longer than ${max} characters`);
  if (value.includes('\u0000')) throw new TransferApiError(`${what} contains a NUL byte`);
  return value;
}

function optionalText(value: unknown, what: string, max = 4096): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  return text(value, what, max);
}

export function parseTransferRequest(body: unknown): TransferRequest {
  const root = object(body, 'The request');
  const from = object(root.from, 'from');
  const to = object(root.to, 'to');
  const mode = root.mode;
  if (mode !== 'copy' && mode !== 'move') throw new TransferApiError('mode must be "copy" or "move"');
  const conflict = root.conflict ?? 'skip';
  if (conflict !== 'skip' && conflict !== 'overwrite' && conflict !== 'rename') {
    throw new TransferApiError('conflict must be "skip", "overwrite" or "rename"');
  }
  if (root.preserveMtime !== undefined && typeof root.preserveMtime !== 'boolean') {
    throw new TransferApiError('preserveMtime must be true or false');
  }
  const fromJail = optionalText(from.jail, 'from.jail');
  const toJail = optionalText(to.jail, 'to.jail');
  return {
    from: {
      serverId: text(from.serverId, 'from.serverId', 128),
      path: text(from.path, 'from.path'),
      ...(fromJail ? { jail: fromJail } : {}),
    },
    to: {
      serverId: text(to.serverId, 'to.serverId', 128),
      dir: text(to.dir, 'to.dir'),
      ...(toJail ? { jail: toJail } : {}),
    },
    mode: mode as TransferMode,
    conflict: conflict as TransferConflict,
    preserveMtime: root.preserveMtime !== false,
  };
}

export interface DeleteSourceRequest {
  /** Only a verified copy may have its source deleted; the unverified "all" scope was removed. */
  scope: 'verified';
  confirm: true;
  /** `widget` (the default) is today's behaviour; `service` is the explicit admin retry. */
  account: DeleteSourceAccount;
}

export function parseDeleteSourceRequest(body: unknown): DeleteSourceRequest {
  const root = object(body, 'The request');
  if (root.confirm !== true) throw new TransferApiError('Confirmation required: send { "confirm": true }');
  const scope = root.scope;
  if (scope === 'all') {
    throw new TransferApiError('Unverified source items are never deleted; only a verified copy may have its source deleted, so use the "verified" scope', 400, 'SCOPE_ALL_REFUSED');
  }
  if (scope !== 'verified') throw new TransferApiError('scope must be "verified"');
  const account = root.account === undefined ? 'widget' : root.account;
  if (account !== 'widget' && account !== 'service') {
    throw new TransferApiError('account must be "widget" or "service"');
  }
  return { scope, confirm: true, account };
}
