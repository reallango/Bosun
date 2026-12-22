/**
 * The words the two verified-delete scripts print when an account may not remove an item, and the one classifier every
 * surface uses. Pure, so the browser can import it as well as the server.
 *
 * `widgets/files/scripts/delete_verified.sh` prints `cannot delete the item` with no detail when `rm` refuses, and
 * `cannot remove the folder: <rmdir error>` for a folder; the PowerShell script prints `cannot delete the item: <reason>`
 * and `cannot remove the folder: <reason>`, where `<reason>` is `permission denied` for an access exception or the
 * system message (for example `Access to the path 'C:\x' is denied.`). A bare form is a refusal by the account, so it
 * counts as a permission failure; a form that names another reason (a file in use, a path too long) does not.
 */

const PERMISSION_DENIED =
  /permission denied|access is denied|access to the path .*? is denied|operation not permitted|not permitted|does not hold the privilege|eacces|eperm|unauthorizedaccess/i;

const BARE_REFUSAL = /^cannot (?:delete the item|remove the folder)(?::\s*)?$/i;

/** Is this per-item delete reason a refusal by the account rather than another failure? */
export function isPermissionDeniedReason(reason: string): boolean {
  const text = String(reason ?? '').trim();
  if (!text) return false;
  return BARE_REFUSAL.test(text) || PERMISSION_DENIED.test(text);
}

/** Every failed item was refused for want of permission (and there is at least one). */
export function isPermissionDeniedDelete(failed: ReadonlyArray<{ reason: string }>): boolean {
  return failed.length > 0 && failed.every(entry => isPermissionDeniedReason(entry.reason));
}

/** Both scripts skip an item that is not there any more with exactly this reason; such an item is not remaining. */
export function isAlreadyGoneReason(reason: string): boolean {
  return /^already gone$/i.test(String(reason ?? '').trim());
}
