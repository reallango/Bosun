import { describe, expect, it } from 'vitest';
import { channelName, channelOptions, channelOptionsWith } from './channels';

describe('release channel names', () => {
  it('shows Stable and Dev for main and dev', () => {
    expect(channelName('main')).toBe('Stable');
    expect(channelName('dev')).toBe('Dev');
    expect(channelName('release')).toBe('Custom: release');
  });

  it('uses a repository\'s own stable and dev branches', () => {
    expect(channelName('release', 'release', 'next')).toBe('Stable');
    expect(channelName('next', 'release', 'next')).toBe('Dev');
    expect(channelName('main', 'release', 'next')).toBe('Stable');
  });

  it('keeps a stored custom branch as an extra option', () => {
    expect(channelOptions()).toEqual([{ value: 'main', label: 'Stable' }, { value: 'dev', label: 'Dev' }]);
    expect(channelOptionsWith('release')).toContainEqual({ value: 'release', label: 'Custom: release' });
    expect(channelOptionsWith('release', 'release', 'next')).toEqual([
      { value: 'release', label: 'Stable' }, { value: 'next', label: 'Dev' },
    ]);
  });
});
