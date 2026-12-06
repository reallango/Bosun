import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

/**
 * Regressions found by running the FreeBSD sample on a real FreeBSD 15.1 host (2026-12-06). The other FreeBSD tests
 * run the scripts against stubbed commands, which cannot notice a wrong pw(8) option or field number, so these pin
 * the facts the real host taught us.
 */
const dir = path.join(process.cwd(), 'docs/examples/os_freebsd/provision');
const read = (f: string) => fs.readFileSync(path.join(dir, f), 'utf8');

describe('FreeBSD provisioning scripts match the real pw(8)', () => {
  it('never passes a password to `pw usermod -p` (that option is the password expiry date: "Invalid date")', () => {
    for (const f of fs.readdirSync(dir)) expect(read(f), f).not.toMatch(/pw usermod [^\n]*\s-p\s/);
  });

  it('disables a password with `-w no`', () => {
    expect(read('shell-account.sh')).toContain('pw usermod "$U" -w no');
    expect(read('service-unlock.sh')).toContain('-w no');
  });

  it('reads the home directory from field 9 of `pw usershow` (field 6 is the password-change time, "0")', () => {
    const shell = read('shell-account.sh');
    expect(shell).not.toMatch(/cut -d: -f6/);
    expect(shell).toMatch(/home=\$\(pw usershow "\$U" \| cut -d: -f9\)/);
    expect(shell).toMatch(/ph=\$\(pw usershow "\$P" \| cut -d: -f9\)/);
  });

  it('the unlock step succeeds when the account is not locked (it is not, after pw useradd)', () => {
    expect(read('service-unlock.sh')).toMatch(/^if .*; then .*; fi\s*$/);
  });
});
