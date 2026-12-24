/**
 * The one place in core that names the File Manager package and the permissions a cross-server transfer uses.
 *
 * The engine itself only knows `TransferPort`; the routes and the real adapter import these names from here, so the rest
 * of core stays package-agnostic. This is the same pattern as the boot-access table for a widget's boot permission.
 */
export const FILES_WIDGET_TYPE = 'files';
export const FILES_PACKAGE_ID = 'files';
/** The File Manager release whose `rename` action can replace an existing file; an overwrite needs it. */
export const FILES_OVERWRITE_PACKAGE_VERSION = '1.6.3';
export const FILES_PERMISSIONS = {
  read: 'files.read',
  write: 'files.write',
  delete: 'files.delete',
  /** The permission the explicit admin retry needs on the source server (the privileged File Manager grant). */
  admin: 'files.admin',
} as const;
