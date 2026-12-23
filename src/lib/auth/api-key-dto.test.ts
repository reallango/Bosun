import { describe, expect, it } from 'vitest';
import { toApiKeyDto } from './api-key-dto';

const row = (createdBy: string | null, over: Record<string, unknown> = {}) => ({
  id: 'k1', name: 'ci', key_prefix: '0a1b2c3d', role: 'admin',
  created_by: createdBy, created_by_username: createdBy, created_at: '2026-01-01T00:00:00.000Z',
  last_used_at: null, last_used_ip: null, expires_at: null, revoked_at: null, ...over,
});

describe('the API key DTO', () => {
  it('marks a key whose creator is gone, and only that key', () => {
    expect(toApiKeyDto(row(null)).creator_deleted).toBe(true);
    expect(toApiKeyDto(row('u1')).creator_deleted).toBe(false);
  });
});
