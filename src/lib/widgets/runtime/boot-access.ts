/**
 * The File Manager's read-only access to the Unraid flash drive (/boot).
 *
 * `files.boot` is an explicit-only permission: no access level holds it, not even Full access. The boot datasets and
 * actions also require the ordinary listing/read permission of the operation they replace, so holding files.boot
 * alone is not enough. That second check lives here, in one table, because a dataset or action declares one
 * permission; the table is the smallest way to require both without a new spec key.
 */

export const BOOT_PERMISSION = 'files.boot';

export const BOOT_BANNER = 'Reading the Unraid flash drive as the administrator (read-only). Access is logged. Sensitive files are blocked.';

const EXTRA: Record<string, readonly string[]> = {
  'dataset:list_boot': ['files.view'],
  'dataset:info_boot': ['files.view'],
  'dataset:read_boot': ['files.read'],
  'action:download_boot': ['files.read'],
  'action:preview_boot': ['files.read'],
};

/** The ordinary permissions a boot dataset or action also needs, beyond files.boot. */
export function extraBootPermissions(widgetType: string, kind: 'dataset' | 'action', id: string): readonly string[] {
  return widgetType === 'files' ? EXTRA[`${kind}:${id}`] ?? [] : [];
}

/** Whether this dataset reads the flash drive (and so must be audited and permission-checked twice). */
export function isBootDataset(widgetType: string, datasetId: string): boolean {
  return extraBootPermissions(widgetType, 'dataset', datasetId).length > 0;
}

/** Whether this action reads the flash drive. */
export function isBootAction(widgetType: string, actionId: string): boolean {
  return extraBootPermissions(widgetType, 'action', actionId).length > 0;
}
