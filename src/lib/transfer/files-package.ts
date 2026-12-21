/**
 * The one place in core that names the File Manager package and the permissions a cross-server transfer uses.
 *
 * The engine itself only knows `TransferPort`; the routes and the real adapter import these names from here, so the rest
 * of core stays package-agnostic. This is the same pattern as the boot-access table for a widget's boot permission.
 */
export const FILES_WIDGET_TYPE = 'files';
export const FILES_PACKAGE_ID = 'files';
export const FILES_PERMISSIONS = {
  read: 'files.read',
  write: 'files.write',
  delete: 'files.delete',
  /** The permission the explicit admin retry needs on the source server (the privileged File Manager grant). */
  admin: 'files.admin',
} as const;
