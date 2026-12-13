import { beforeEach, describe, expect, it } from 'vitest';
import { claimActiveFilesBlock, isActiveFilesBlock, releaseFilesBlock, resetActiveFilesBlock } from './files-active-block';

describe('active Files block', () => {
  beforeEach(() => resetActiveFilesBlock());

  it('does not let any block handle Delete before someone touches one', () => {
    expect(isActiveFilesBlock('card-1')).toBe(false);
    expect(isActiveFilesBlock('card-2')).toBe(false);
  });

  it('moves Delete to the card whose row was selected last', () => {
    claimActiveFilesBlock('card-1');
    expect(isActiveFilesBlock('card-1')).toBe(true);

    claimActiveFilesBlock('card-2');
    expect(isActiveFilesBlock('card-1')).toBe(false);
    expect(isActiveFilesBlock('card-2')).toBe(true);
  });

  it('does not let an old card clear the new card when it unmounts', () => {
    claimActiveFilesBlock('card-1');
    claimActiveFilesBlock('card-2');

    releaseFilesBlock('card-1');
    expect(isActiveFilesBlock('card-2')).toBe(true);

    releaseFilesBlock('card-2');
    expect(isActiveFilesBlock('card-2')).toBe(false);
  });

  it('drops the claim when the active card empties its selection', () => {
    claimActiveFilesBlock('card-1');
    releaseFilesBlock('card-1');
    expect(isActiveFilesBlock('card-1')).toBe(false);
  });
});
