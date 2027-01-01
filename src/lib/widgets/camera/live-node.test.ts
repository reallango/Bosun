import { describe, expect, it } from 'vitest';
import { cameraLive } from './live-node';

describe('the live view manager of this node', () => {
  it('is one object for the whole process, so every viewer of a camera shares one host process', () => {
    expect(cameraLive()).toBe(cameraLive());
  });
});
