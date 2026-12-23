'use client';

import { TriangleAlert } from 'lucide-react';

interface KeyWithCreator {
  creator_deleted: boolean;
  status: 'active' | 'revoked' | 'expired';
}

/** Active keys whose creator is gone: they keep their own level and need a decision. */
export function creatorDeletedActiveCount(keys: readonly KeyWithCreator[]): number {
  return keys.filter(k => k.creator_deleted && k.status === 'active').length;
}

export function CreatorDeletedBadge() {
  return (
    <span
      className="whitespace-nowrap rounded bg-warning/15 px-2 py-0.5 text-xs text-warning"
      title="The account that created this key was deleted. The key keeps its own access level until it is revoked."
    >
      Creator deleted
    </span>
  );
}

export function OrphanedKeysWarning({ count }: { count: number }) {
  if (count === 0) return null;
  return (
    <div role="alert" className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
      <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
      <span>
        <strong>{count} active API key{count === 1 ? '' : 's'} {count === 1 ? 'has' : 'have'} no creator</strong> because
        the person who created {count === 1 ? 'it was' : 'them was'} deleted. {count === 1
          ? 'It keeps its own access level, with nobody\'s level limiting it.'
          : 'They keep their own access levels, with nobody\'s level limiting them.'} Revoke {count === 1
          ? 'it if you do not recognise it'
          : 'the ones you do not recognise'}.
      </span>
    </div>
  );
}
