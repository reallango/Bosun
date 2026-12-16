import { describe, expect, it } from 'vitest';
import { BOOT_BANNER, extraBootPermissions, isBootAction, isBootDataset } from './boot-access';

describe('the flash drive permission table', () => {
  it('requires the ordinary read permission of each boot operation', () => {
    expect(extraBootPermissions('files', 'dataset', 'list_boot')).toEqual(['files.view']);
    expect(extraBootPermissions('files', 'dataset', 'info_boot')).toEqual(['files.view']);
    expect(extraBootPermissions('files', 'dataset', 'read_boot')).toEqual(['files.read']);
    expect(extraBootPermissions('files', 'action', 'download_boot')).toEqual(['files.read']);
    expect(extraBootPermissions('files', 'action', 'preview_boot')).toEqual(['files.read']);
  });

  it('never treats another widget or an ordinary dataset as a boot read', () => {
    expect(extraBootPermissions('docker', 'dataset', 'list_boot')).toEqual([]);
    expect(extraBootPermissions('files', 'dataset', 'list')).toEqual([]);
    expect(isBootDataset('files', 'list')).toBe(false);
    expect(isBootAction('files', 'download')).toBe(false);
    expect(isBootDataset('files', 'list_boot')).toBe(true);
    expect(isBootAction('files', 'download_boot')).toBe(true);
  });

  it('shows one fixed banner', () => {
    expect(BOOT_BANNER).toContain('Unraid flash drive');
    expect(BOOT_BANNER).toContain('read-only');
    expect(BOOT_BANNER).toContain('Access is logged');
    expect(BOOT_BANNER).toContain('Sensitive files are blocked');
  });
});
