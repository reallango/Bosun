import { describe, expect, it } from 'vitest';
import { unsealParams } from './dataset-secrets';

describe('unsealParams refuses secret handles', () => {
  it('refuses a secret: handle in an action parameter or dataset argument', () => {
    expect(() => unsealParams({ password: 'secret:vm/test/one' }, { serverId: 'srv-1', target: 'vm-1' }))
      .toThrow(/secret handle cannot be used here/);
    expect(() => unsealParams({ args: ['ok', { nested: 'secret:one' }] }, { serverId: 'srv-1', target: 'vm-1' }))
      .toThrow(/secret handle cannot be used here/);
  });

  it('leaves ordinary parameters alone', () => {
    expect(unsealParams({ password: 'not-a-handle' }, { serverId: 'srv-1', target: 'vm-1' }))
      .toEqual({ params: { password: 'not-a-handle' }, opened: [] });
  });
});
