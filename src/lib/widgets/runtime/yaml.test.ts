import { describe, it, expect } from 'vitest';
import { yamlProblems } from './yaml';

describe('yamlProblems', () => {
  it('accepts an empty text and a compose file', () => {
    expect(yamlProblems('')).toEqual([]);
    expect(yamlProblems('   \n')).toEqual([]);
    expect(yamlProblems('services:\n  web:\n    image: nginx:latest\n    ports:\n      - "8080:80"\n')).toEqual([]);
  });

  it('reports the line of a bad indentation or a missing colon', () => {
    const bad = yamlProblems('services:\n  web:\n   image: nginx\n    ports:\n      - 80\n');
    expect(bad).toHaveLength(1);
    expect(bad[0].line).toBe(4);
    expect(bad[0].message.length).toBeGreaterThan(0);
  });

  it('reports a duplicate key on its own line', () => {
    const dup = yamlProblems('services:\n  web:\n    image: a\n    image: b\n');
    expect(dup[0].line).toBe(4);
    expect(dup[0].message).toMatch(/duplicat/i);
  });

  it('asks for a mapping at the top', () => {
    expect(yamlProblems('- a\n- b\n')[0]).toMatchObject({ line: 1 });
    expect(yamlProblems('just text')[0].message).toMatch(/starts with "services:"/);
  });

  it('reports a text that is too long without parsing it', () => {
    expect(yamlProblems('a: b\n'.repeat(30000))[0].message).toMatch(/too long/);
  });
});
