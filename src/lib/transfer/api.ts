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
  scope: 'verified' | 'all';
  confirm: true;
  acknowledge?: 'unverified';
  /** `widget` (the default) is today's behaviour; `service` is the explicit admin retry. */
  account: DeleteSourceAccount;
}

export function parseDeleteSourceRequest(body: unknown): DeleteSourceRequest {
  const root = object(body, 'The request');
  if (root.confirm !== true) throw new TransferApiError('Confirmation required: send { "confirm": true }');
  const scope = root.scope;
  if (scope !== 'verified' && scope !== 'all') throw new TransferApiError('scope must be "verified" or "all"');
  if (root.acknowledge !== undefined && root.acknowledge !== 'unverified') {
    throw new TransferApiError('acknowledge must be "unverified" when it is sent');
  }
  const account = root.account === undefined ? 'widget' : root.account;
  if (account !== 'widget' && account !== 'service') {
    throw new TransferApiError('account must be "widget" or "service"');
  }
  // The admin retry only ever runs the verified path: unverified items are never deleted as the service account.
  if (account === 'service' && scope === 'all') {
    throw new TransferApiError('The "all" scope cannot use the admin account; only verified items can be deleted as the admin account', 400, 'SCOPE_ALL_REFUSED');
  }
  return {
    scope,
    confirm: true,
    account,
    ...(root.acknowledge === 'unverified' ? { acknowledge: 'unverified' as const } : {}),
  };
}
