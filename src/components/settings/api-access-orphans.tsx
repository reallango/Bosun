'use client';

export function CreatorDeletedBadge() {
  return (
    <span
      className="whitespace-nowrap rounded bg-warning/15 px-2 py-0.5 text-xs text-warning"
      title="This key no longer works because the account that created it was deleted."
    >
      Creator deleted
    </span>
  );
}
