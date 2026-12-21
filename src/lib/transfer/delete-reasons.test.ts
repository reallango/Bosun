import { describe, expect, it } from 'vitest';
import { isAlreadyGoneReason, isPermissionDeniedDelete, isPermissionDeniedReason } from './delete-reasons';

describe('the permission-denied classifier', () => {
  it('recognises the bare refusals the POSIX and Windows delete scripts print', () => {
    expect(isPermissionDeniedReason('cannot delete the item')).toBe(true);
    expect(isPermissionDeniedReason('cannot delete the item: ')).toBe(true);
    expect(isPermissionDeniedReason('cannot remove the folder')).toBe(true);
  });

  it('recognises the Linux permission and privilege forms', () => {
    expect(isPermissionDeniedReason('Permission denied')).toBe(true);
    expect(isPermissionDeniedReason('Operation not permitted')).toBe(true);
    expect(isPermissionDeniedReason("cannot remove the folder: rmdir: failed to remove '/srv/data': Permission denied")).toBe(true);
    expect(isPermissionDeniedReason('cannot delete the item: EACCES')).toBe(true);
  });

  it('recognises the PowerShell forms, including the system message', () => {
    expect(isPermissionDeniedReason('cannot delete the item: permission denied')).toBe(true);
    expect(isPermissionDeniedReason("cannot delete the item: Access to the path 'C:\\Users\\Public\\a.txt' is denied.")).toBe(true);
    expect(isPermissionDeniedReason("cannot remove the folder: Access to the path 'C:\\Data\\x' is denied.")).toBe(true);
    expect(isPermissionDeniedReason('access is denied')).toBe(true);
  });

  it('does not treat another delete failure as a permission refusal', () => {
    for (const reason of [
      'changed since the copy', 'not empty', 'already gone', 'read-only', 'no content hash',
      'it is now a symbolic link', 'it is now a folder', 'it is now a special file', 'cannot read the item',
      'file is in use by another process', 'the path is too long for this host',
      'cannot delete the item: file is in use by another process',
      'cannot remove the folder: the folder is not empty', '', '   ',
    ]) {
      expect(isPermissionDeniedReason(reason), reason).toBe(false);
    }
  });

  it('tells an item that is not there any more apart from one that is still there', () => {
    expect(isAlreadyGoneReason('already gone')).toBe(true);
    expect(isAlreadyGoneReason(' Already Gone ')).toBe(true);
    expect(isAlreadyGoneReason('not empty')).toBe(false);
    expect(isAlreadyGoneReason('changed since the copy')).toBe(false);
    expect(isAlreadyGoneReason('')).toBe(false);
  });

  it('is true only when there is at least one failure and every failure is a refusal', () => {
    expect(isPermissionDeniedDelete([])).toBe(false);
    expect(isPermissionDeniedDelete([{ reason: 'cannot delete the item' }, { reason: 'permission denied' }])).toBe(true);
    expect(isPermissionDeniedDelete([{ reason: 'cannot delete the item' }, { reason: 'changed since the copy' }])).toBe(false);
  });
});
